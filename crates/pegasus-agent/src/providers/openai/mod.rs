mod codex;
mod completions;
mod completions_reasoning;
mod completions_stream;
mod http;
mod responses;
mod responses_stream;
mod sse;

use std::collections::HashMap;
use std::time::Instant;

use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

pub use codex::stream as stream_codex;
pub use completions::stream as stream_completions;
pub use responses::stream as stream_responses;

use super::anthropic::new_output;
use super::{num, obj, s, str_at};
use crate::session::Value;
use http::{Failure, format_error};

pub use super::anthropic::{Context, Event, http_client};

#[derive(Default, Clone)]
pub struct OpenAiOptions {
    pub api_key: Option<String>,
    pub headers: Vec<(String, Option<String>)>,
    pub temperature: Option<f64>,
    pub max_tokens: Option<f64>,
    pub cache_retention: Option<String>,
    pub session_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub reasoning_summary: Option<String>,
    pub service_tier: Option<String>,
    pub tool_choice: Option<Value>,
    pub text_verbosity: Option<String>,
    pub sampling_params: Option<Value>,
    pub max_retries: u32,
    pub max_retry_delay_ms: Option<f64>,
    pub timeout_ms: Option<u64>,
    pub base_url_override: Option<String>,
    pub env: HashMap<String, String>,
    pub cancel: Option<CancellationToken>,
}

impl OpenAiOptions {
    pub fn from_json(v: &Value) -> OpenAiOptions {
        let text = |k: &str| str_at(v, k).map(str::to_owned);
        let number = |k: &str| v.get(k).and_then(Value::as_f64);
        let mut o = OpenAiOptions {
            api_key: text("apiKey"),
            temperature: number("temperature"),
            max_tokens: number("maxTokens"),
            cache_retention: text("cacheRetention"),
            session_id: text("sessionId"),
            reasoning_effort: text("reasoningEffort"),
            reasoning_summary: text("reasoningSummary"),
            service_tier: text("serviceTier"),
            tool_choice: v.get("toolChoice").filter(|t| **t != Value::Null).cloned(),
            text_verbosity: text("textVerbosity"),
            sampling_params: v.get("samplingParams").filter(|t| **t != Value::Null).cloned(),
            max_retries: number("maxRetries").map_or(0, |n| n.max(0.0) as u32),
            max_retry_delay_ms: number("maxRetryDelayMs"),
            timeout_ms: number("timeoutMs").map(|n| n as u64),
            base_url_override: text("baseUrlOverride"),
            ..OpenAiOptions::default()
        };
        if let Some(Value::Object(fields)) = v.get("headers") {
            o.headers = fields.iter().map(|(k, val)| (k.clone(), val.as_str().map(str::to_owned))).collect();
        }
        if let Some(Value::Object(fields)) = v.get("env") {
            o.env = fields.iter().filter_map(|(k, val)| val.as_str().map(|t| (k.clone(), t.to_owned()))).collect();
        }
        o
    }

    pub(super) fn base_url(&self, model: &Value) -> String {
        self.base_url_override.clone().unwrap_or_else(|| str_at(model, "baseUrl").unwrap_or("").to_owned())
    }

    pub(super) fn env_value(&self, name: &str) -> Option<String> {
        self.env.get(name).cloned().or_else(|| std::env::var(name).ok())
    }
}

pub(super) struct Out {
    pub output: Value,
    tx: UnboundedSender<Event>,
    started: Instant,
}

impl Out {
    pub fn new(model: &Value, tx: UnboundedSender<Event>) -> Out {
        Out { output: new_output(model), tx, started: Instant::now() }
    }

    pub fn emit(&self, event: Event) {
        let _ = self.tx.send(event);
    }

    pub fn content(&mut self) -> &mut Vec<Value> {
        match self.output.get_mut("content") {
            Some(Value::Array(items)) => items,
            _ => unreachable!("output.content is created as an array"),
        }
    }

    pub fn push_block(&mut self, block: Value) -> usize {
        self.content().push(block);
        self.content().len() - 1
    }

    pub fn block(&mut self, index: usize) -> &mut Value {
        &mut self.content()[index]
    }

    pub fn stop_reason(&self) -> &str {
        str_at(&self.output, "stopReason").unwrap_or("")
    }

    fn timed(&mut self) {
        self.output.set("durationMs", num(self.started.elapsed().as_millis() as f64));
    }

    pub fn done(mut self) -> Value {
        self.timed();
        let reason = self.stop_reason().to_owned();
        let message = self.output.clone();
        self.emit(Event::Done { reason, message });
        self.output
    }

    pub fn fail(mut self, aborted: bool, message: &str) -> Value {
        let reason = if aborted { "aborted" } else { "error" };
        self.output.set("stopReason", s(reason));
        self.output.set("errorMessage", s(message));
        self.timed();
        let error = self.output.clone();
        self.emit(Event::Error { reason: reason.to_owned(), error });
        self.output
    }
}

pub(super) fn compat_value<'a>(model: &'a Value, key: &str) -> Option<&'a Value> {
    model.get("compat").and_then(|c| c.get(key)).filter(|v| **v != Value::Null)
}

pub(super) fn compat_bool(model: &Value, key: &str, default: bool) -> bool {
    compat_value(model, key).and_then(Value::as_bool).unwrap_or(default)
}

pub(super) fn thinking_level(model: &Value, level: &str) -> Option<Value> {
    model.get("thinkingLevelMap").and_then(|m| m.get(level)).cloned()
}

pub(super) fn thinking_string(model: &Value, level: &str) -> Option<String> {
    thinking_level(model, level).and_then(|v| v.as_str().map(str::to_owned))
}

pub(super) fn js_text(v: Option<&Value>) -> String {
    match v {
        None => "undefined".to_owned(),
        Some(Value::String(t)) => t.clone(),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
        Some(other) => other.to_js_string(),
    }
}

pub(super) fn sanitize_id_units(part: &str) -> String {
    let mut out = String::new();
    for c in part.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
        } else {
            out.extend(std::iter::repeat_n('_', c.len_utf16()));
        }
    }
    out
}

pub(super) fn text_or(v: Option<&Value>) -> &str {
    v.and_then(Value::as_str).unwrap_or("")
}

pub(super) fn short_hash(text: &str) -> String {
    let (mut h1, mut h2): (u32, u32) = (0xdead_beef, 0x41c6_ce57);
    for unit in text.encode_utf16() {
        let ch = u32::from(unit);
        h1 = (h1 ^ ch).wrapping_mul(2_654_435_761);
        h2 = (h2 ^ ch).wrapping_mul(1_597_334_677);
    }
    h1 = (h1 ^ (h1 >> 16)).wrapping_mul(2_246_822_507) ^ (h2 ^ (h2 >> 13)).wrapping_mul(3_266_489_909);
    h2 = (h2 ^ (h2 >> 16)).wrapping_mul(2_246_822_507) ^ (h1 ^ (h1 >> 13)).wrapping_mul(3_266_489_909);
    format!("{}{}", base36(h2), base36(h1))
}

fn base36(mut n: u32) -> String {
    if n == 0 {
        return "0".to_owned();
    }
    let mut digits = Vec::new();
    while n > 0 {
        digits.push(char::from_digit(n % 36, 36).expect("digit below 36"));
        n /= 36;
    }
    digits.iter().rev().collect()
}

pub(super) fn clamp_prompt_cache_key(key: &str) -> String {
    key.chars().take(64).collect()
}

pub(super) fn join_url(base: &str, path: &str) -> String {
    if base.ends_with('/') && path.starts_with('/') { format!("{base}{}", &path[1..]) } else { format!("{base}{path}") }
}

pub(super) fn resolve_cache_retention(opts: &OpenAiOptions) -> String {
    match opts.cache_retention.as_deref().filter(|r| !r.is_empty()) {
        Some(r) => r.to_owned(),
        None if opts.env_value("PI_CACHE_RETENTION").as_deref() == Some("long") => "long".to_owned(),
        None => "short".to_owned(),
    }
}

pub(super) fn has_header(headers: &[(String, Option<String>)], name: &str) -> bool {
    headers.iter().any(|(k, v)| k.eq_ignore_ascii_case(name) && v.as_deref().is_some_and(|v| !super::js_trim(v).is_empty()))
}

pub(super) fn client_api_key(model: &Value, opts: &OpenAiOptions) -> Result<String, String> {
    if let Some(key) = opts.api_key.as_deref().filter(|k| !k.is_empty()) {
        return Ok(key.to_owned());
    }
    if has_header(&opts.headers, "authorization") || has_header(&opts.headers, "cf-aig-authorization") {
        return Ok("unused".to_owned());
    }
    Err(format!("No API key for provider: {}", str_at(model, "provider").unwrap_or("undefined")))
}

pub(super) fn put_header(merged: &mut Vec<(String, String)>, name: &str, value: Option<&str>) {
    merged.retain(|(k, _)| !k.eq_ignore_ascii_case(name));
    if let Some(v) = value {
        merged.push((name.to_owned(), v.to_owned()));
    }
}

pub(super) fn base_headers(model: &Value) -> Vec<(String, String)> {
    let mut merged = Vec::new();
    put_header(&mut merged, "user-agent", Some(concat!("pi/1.10.0 (rust; pegasus-agent/", env!("CARGO_PKG_VERSION"), ")")));
    if let Some(Value::Object(fields)) = model.get("headers") {
        for (k, v) in fields {
            put_header(&mut merged, k, v.as_str());
        }
    }
    merged
}

pub(super) fn sdk_headers(api_key: &str, ours: Vec<(String, Option<String>)>) -> Vec<(String, String)> {
    let mut merged = Vec::new();
    put_header(&mut merged, "accept", Some("application/json"));
    put_header(&mut merged, "content-type", Some("application/json"));
    put_header(&mut merged, "authorization", Some(&format!("Bearer {api_key}")));
    for (k, v) in ours {
        put_header(&mut merged, &k, v.as_deref());
    }
    merged
}

pub(super) fn finish_event(out: Out, opts: &OpenAiOptions, result: Result<(), Failure>, prefix: Option<&str>, raw_metadata: bool, decorate: fn(String) -> String) -> Value {
    let aborted = http::is_cancelled(opts);
    match result {
        Ok(()) if aborted => out.fail(true, http::ABORTED),
        Ok(()) => out.done(),
        Err(failure) => {
            let mut message = format_error(&failure, prefix);
            if raw_metadata
                && let Some(raw) = failure.error.as_ref().and_then(|e| e.get("metadata")).and_then(|m| m.get("raw")).filter(|r| r.truthy())
            {
                let raw = js_text(Some(raw));
                if !message.contains(&raw) {
                    message.push('\n');
                    message.push_str(&raw);
                }
            }
            out.fail(aborted, &decorate(message))
        }
    }
}

pub(super) fn tools_fail_closed(ctx: &Context) -> Option<String> {
    ctx.tools
        .iter()
        .any(|t| t.get("constrainedSampling").is_some_and(Value::truthy))
        .then(|| "Tools with constrained sampling are not ported to the Rust OpenAI clients yet".to_owned())
}

pub(super) fn unported_compat(model: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find(|k| compat_value(model, k).is_some_and(Value::truthy))
        .map(|k| format!("Model compat option {k} is not ported to the Rust OpenAI clients yet"))
}

pub(super) fn calculate_cost(model: &Value, usage: &mut Value) {
    let rates = model.get("cost").cloned().unwrap_or(Value::Null);
    let image_rate = rates.get("imageOutput").and_then(Value::as_f64);
    super::calculate_cost_with(&rates, usage, |rate, output| match image_rate {
        Some(image) => image * output / 1_000_000.0,
        None => rate * output / 1_000_000.0,
    });
}

pub(super) fn new_obj() -> Value {
    obj([])
}

const LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

pub(super) fn supported_levels(model: &Value) -> Vec<&'static str> {
    if !model.get("reasoning").is_some_and(Value::truthy) {
        return vec!["off"];
    }
    LEVELS
        .iter()
        .copied()
        .filter(|level| match thinking_level(model, level) {
            Some(Value::Null) => false,
            None if matches!(*level, "xhigh" | "max") => false,
            _ => true,
        })
        .collect()
}

pub(super) fn clamp_thinking_level(model: &Value, level: &str) -> String {
    let available = supported_levels(model);
    if available.contains(&level) {
        return level.to_owned();
    }
    let Some(requested) = LEVELS.iter().position(|l| *l == level) else { return available.first().copied().unwrap_or("off").to_owned() };
    LEVELS[requested..]
        .iter()
        .chain(LEVELS[..requested].iter().rev())
        .find(|l| available.contains(l))
        .copied()
        .or(available.first().copied())
        .unwrap_or("off")
        .to_owned()
}

pub(super) fn merge_sampling(model: &Value, level: &str, request: Option<&Value>) -> Option<Value> {
    let by_level = model.get("samplingParamsByThinkingLevel").and_then(|m| m.get(&clamp_thinking_level(model, level))).filter(|v| v.truthy());
    let base = model.get("samplingParams").filter(|v| v.truthy());
    let request = request.filter(|v| v.truthy());
    if base.is_none() && by_level.is_none() && request.is_none() {
        return None;
    }
    let mut merged = new_obj();
    for source in [base, by_level, request].into_iter().flatten() {
        if let Value::Object(fields) = source {
            for (k, v) in fields {
                merged.set(k, v.clone());
            }
        }
    }
    Some(merged)
}

pub(super) fn assign_sampling(params: &mut Value, sampling: Option<Value>) {
    if let Some(Value::Object(fields)) = sampling {
        for (k, v) in fields {
            params.set(&k, v);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_hash_matches_pi_ai() {
        assert_eq!(short_hash(""), "k4n83c7h0j2b");
        assert_eq!(short_hash("call_abc|fc_xyz"), "1vb1f7uyitpow");
        assert_eq!(short_hash("h\u{e9}llo\u{1f642}"), "14602br1gvltyn");
    }

    #[test]
    fn urls_and_cache_keys() {
        assert_eq!(join_url("https://x.test/v1/", "/responses"), "https://x.test/v1/responses");
        assert_eq!(join_url("https://x.test/v1", "/responses"), "https://x.test/v1/responses");
        assert_eq!(clamp_prompt_cache_key(&"é".repeat(70)).chars().count(), 64);
    }
}
