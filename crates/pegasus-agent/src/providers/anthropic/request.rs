//! Request building: port of `buildParams`, `convertMessages`, `convertTools` and `createClient` headers
//! from pi-ai 1.5.2 `anthropic-messages.ts`, over JSON `Value`s so key order matches `JSON.stringify` of the TS body.

use std::collections::HashMap;

use tokio_util::sync::CancellationToken;

use crate::providers::transform::{TargetModel, split_error_tool_result_images, transform_messages};
use crate::providers::{js_trim, num, obj, s, str_at};
use crate::session::Value;

pub const CLAUDE_CODE_VERSION: &str = "2.1.322";
const CLAUDE_CODE_TOOLS: [&str; 17] = [
    "Read", "Write", "Edit", "Bash", "Grep", "Glob", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "KillShell",
    "NotebookEdit", "Skill", "Task", "TaskOutput", "TodoWrite", "WebFetch", "WebSearch",
];
const FINE_GRAINED_TOOL_STREAMING_BETA: &str = "fine-grained-tool-streaming-2025-05-14";
const INTERLEAVED_THINKING_BETA: &str = "interleaved-thinking-2025-05-14";
const SERVER_SIDE_FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";

#[derive(Default, Clone)]
pub struct Context {
    pub system_prompt: Option<String>,
    pub tools: Vec<Value>,
    pub messages: Vec<Value>,
}

impl Context {
    /// `{systemPrompt?, tools?, messages}`; later `system` role messages are not part of this port.
    pub fn from_json(v: &Value) -> Context {
        let list = |key: &str| v.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
        Context {
            system_prompt: str_at(v, "systemPrompt").map(str::to_owned),
            tools: list("tools"),
            messages: list("messages").into_iter().filter(|m| str_at(m, "role") != Some("system")).collect(),
        }
    }
}

#[derive(Default, Clone)]
pub struct StreamOptions {
    pub api_key: Option<String>,
    pub headers: Vec<(String, Option<String>)>,
    pub temperature: Option<f64>,
    pub max_tokens: Option<f64>,
    pub cache_retention: Option<String>,
    pub thinking_enabled: Option<bool>,
    pub thinking_budget_tokens: Option<f64>,
    pub thinking_display: Option<String>,
    pub effort: Option<String>,
    pub interleaved_thinking: Option<bool>,
    pub tool_choice: Option<Value>,
    pub metadata_user_id: Option<String>,
    pub max_retries: u32,
    pub max_retry_delay_ms: Option<f64>,
    pub timeout_ms: Option<u64>,
    pub env: HashMap<String, String>,
    pub cancel: Option<CancellationToken>,
}

impl StreamOptions {
    pub fn from_json(v: &Value) -> StreamOptions {
        let text = |k: &str| str_at(v, k).map(str::to_owned);
        let number = |k: &str| v.get(k).and_then(Value::as_f64);
        let mut o = StreamOptions {
            api_key: text("apiKey"),
            temperature: number("temperature"),
            max_tokens: number("maxTokens"),
            cache_retention: text("cacheRetention"),
            thinking_enabled: v.get("thinkingEnabled").and_then(Value::as_bool),
            thinking_budget_tokens: number("thinkingBudgetTokens"),
            thinking_display: text("thinkingDisplay"),
            effort: text("effort"),
            interleaved_thinking: v.get("interleavedThinking").and_then(Value::as_bool),
            tool_choice: v.get("toolChoice").cloned(),
            metadata_user_id: v.get("metadata").and_then(|m| str_at(m, "user_id")).map(str::to_owned),
            max_retries: number("maxRetries").map_or(0, |n| n.max(0.0) as u32),
            max_retry_delay_ms: number("maxRetryDelayMs"),
            timeout_ms: number("timeoutMs").map(|n| n as u64),
            ..StreamOptions::default()
        };
        if let Some(Value::Object(fields)) = v.get("headers") {
            o.headers = fields.iter().map(|(k, val)| (k.clone(), val.as_str().map(str::to_owned))).collect();
        }
        if let Some(Value::Object(fields)) = v.get("env") {
            o.env = fields.iter().filter_map(|(k, val)| val.as_str().map(|t| (k.clone(), t.to_owned()))).collect();
        }
        o
    }
}

pub struct BuiltRequest {
    pub body: Value,
    pub betas: Vec<String>,
    pub tools: Vec<Value>,
}

fn compat_flag(model: &Value, key: &str, default: bool) -> bool {
    model.get("compat").and_then(|c| c.get(key)).and_then(Value::as_bool).unwrap_or(default)
}

fn is_unset(v: Option<&Value>) -> bool {
    matches!(v, None | Some(Value::Null))
}

pub fn is_oauth_token(api_key: &str) -> bool {
    api_key.contains("sk-ant-oat")
}

fn to_claude_code_name(name: &str) -> String {
    CLAUDE_CODE_TOOLS.iter().find(|t| t.eq_ignore_ascii_case(name)).map_or_else(|| name.to_owned(), |t| (*t).to_owned())
}

pub fn from_claude_code_name(name: &str, tools: &[Value]) -> String {
    let lower = name.to_lowercase();
    tools
        .iter()
        .filter_map(|t| str_at(t, "name"))
        .find(|n| n.to_lowercase() == lower)
        .map_or_else(|| name.to_owned(), str::to_owned)
}

fn normalize_tool_call_id(id: &str) -> String {
    id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).take(64).collect()
}

fn env_value(opts: &StreamOptions, name: &str) -> Option<String> {
    opts.env.get(name).cloned().or_else(|| std::env::var(name).ok())
}

fn cache_control(model: &Value, opts: &StreamOptions) -> Option<Value> {
    let retention = match opts.cache_retention.as_deref().filter(|r| !r.is_empty()) {
        Some(r) => r.to_owned(),
        None if env_value(opts, "PI_CACHE_RETENTION").as_deref() == Some("long") => "long".to_owned(),
        None => "short".to_owned(),
    };
    if retention == "none" {
        return None;
    }
    let mut cc = obj([("type", s("ephemeral"))]);
    if retention == "long" && compat_flag(model, "supportsLongCacheRetention", true) {
        cc.set("ttl", s("1h"));
    }
    Some(cc)
}

fn image_block(image: &Value) -> Value {
    obj([
        ("type", s("image")),
        ("source", obj([("type", s("base64")), ("media_type", image.get("mimeType").cloned().unwrap_or(Value::Null)), ("data", image.get("data").cloned().unwrap_or(Value::Null))])),
    ])
}

fn text_block(text: &str) -> Value {
    obj([("type", s("text")), ("text", s(text))])
}

fn convert_content_blocks(content: &[Value]) -> Value {
    if !content.iter().any(|c| str_at(c, "type") == Some("image")) {
        return s(content.iter().map(|c| str_at(c, "text").unwrap_or("")).collect::<Vec<_>>().join("\n"));
    }
    let mut blocks: Vec<Value> = content
        .iter()
        .map(|b| if str_at(b, "type") == Some("text") { text_block(str_at(b, "text").unwrap_or("")) } else { image_block(b) })
        .collect();
    if !blocks.iter().any(|b| str_at(b, "type") == Some("text")) {
        blocks.insert(0, text_block("(see attached image)"));
    }
    Value::Array(blocks)
}

fn as_blocks(v: Option<&Value>) -> &[Value] {
    v.and_then(Value::as_array).map_or(&[], |a| a.as_slice())
}

fn convert_messages(messages: &[Value], is_oauth: bool, cc: Option<&Value>) -> Vec<Value> {
    let mut params: Vec<Value> = Vec::new();
    let mut i = 0;
    while i < messages.len() {
        let msg = &messages[i];
        match str_at(msg, "role") {
            Some("user") => match msg.get("content") {
                Some(Value::String(text)) => {
                    if !js_trim(text).is_empty() {
                        params.push(obj([("role", s("user")), ("content", s(text.as_str()))]));
                    }
                }
                other => {
                    let blocks: Vec<Value> = as_blocks(other)
                        .iter()
                        .map(|item| if str_at(item, "type") == Some("text") { text_block(str_at(item, "text").unwrap_or("")) } else { image_block(item) })
                        .filter(|b| str_at(b, "type") != Some("text") || !js_trim(str_at(b, "text").unwrap_or("")).is_empty())
                        .collect();
                    if !blocks.is_empty() {
                        params.push(obj([("role", s("user")), ("content", Value::Array(blocks))]));
                    }
                }
            },
            Some("assistant") => {
                let mut blocks = Vec::new();
                for block in as_blocks(msg.get("content")) {
                    match str_at(block, "type") {
                        Some("text") => {
                            let text = str_at(block, "text").unwrap_or("");
                            if !js_trim(text).is_empty() {
                                blocks.push(text_block(text));
                            }
                        }
                        Some("thinking") => {
                            if block.get("redacted").is_some_and(Value::truthy) {
                                blocks.push(obj([("type", s("redacted_thinking")), ("data", block.get("thinkingSignature").cloned().unwrap_or(Value::Null))]));
                                continue;
                            }
                            let thinking = str_at(block, "thinking").unwrap_or("");
                            let signature = str_at(block, "thinkingSignature").filter(|sig| !js_trim(sig).is_empty());
                            if js_trim(thinking).is_empty() && signature.is_none() {
                                continue;
                            }
                            blocks.push(match signature {
                                Some(sig) => obj([("type", s("thinking")), ("thinking", s(thinking)), ("signature", s(sig))]),
                                None => text_block(thinking),
                            });
                        }
                        Some("toolCall") => {
                            let name = str_at(block, "name").unwrap_or("");
                            let input = block.get("arguments").filter(|a| a.truthy()).cloned().unwrap_or_else(|| obj([]));
                            blocks.push(obj([
                                ("type", s("tool_use")),
                                ("id", block.get("id").cloned().unwrap_or(Value::Null)),
                                ("name", s(if is_oauth { to_claude_code_name(name) } else { name.to_owned() })),
                                ("input", input),
                            ]));
                        }
                        _ => {}
                    }
                }
                if !blocks.is_empty() {
                    params.push(obj([("role", s("assistant")), ("content", Value::Array(blocks))]));
                }
            }
            Some("toolResult") => {
                let mut results = Vec::new();
                let mut error_images = Vec::new();
                let mut j = i;
                while j < messages.len() && str_at(&messages[j], "role") == Some("toolResult") {
                    let tool = &messages[j];
                    let split = split_error_tool_result_images(tool);
                    let content: &[Value] = split.as_ref().map_or_else(|| as_blocks(tool.get("content")), |sp| sp.content.as_slice());
                    let mut result = obj([("type", s("tool_result")), ("tool_use_id", tool.get("toolCallId").cloned().unwrap_or(Value::Null)), ("content", convert_content_blocks(content))]);
                    if let Some(is_error) = tool.get("isError") {
                        result.set("is_error", is_error.clone());
                    }
                    results.push(result);
                    if let Some(sp) = split {
                        error_images.push(text_block(&sp.caption));
                        error_images.extend(sp.images.iter().map(image_block));
                    }
                    j += 1;
                }
                i = j - 1;
                results.extend(error_images);
                params.push(obj([("role", s("user")), ("content", Value::Array(results))]));
            }
            _ => {}
        }
        i += 1;
    }
    if let (Some(cc), Some(last)) = (cc, params.last_mut())
        && str_at(last, "role") == Some("user")
    {
        match last.get_mut("content") {
            Some(Value::Array(blocks)) => {
                if let Some(block) = blocks.last_mut()
                    && matches!(str_at(block, "type"), Some("text" | "image" | "tool_result"))
                {
                    block.set("cache_control", cc.clone());
                }
            }
            Some(Value::String(text)) => {
                let wrapped = obj([("type", s("text")), ("text", s(text.as_str())), ("cache_control", cc.clone())]);
                last.set("content", Value::Array(vec![wrapped]));
            }
            _ => {}
        }
    }
    params
}

fn convert_tools(tools: &[Value], is_oauth: bool, eager: bool, cc: Option<&Value>) -> Vec<Value> {
    tools
        .iter()
        .enumerate()
        .map(|(index, tool)| {
            let schema = tool.get("parameters");
            let field = |key: &str| schema.and_then(|p| p.get(key)).filter(|v| !matches!(v, Value::Null));
            let mut input = obj([
                ("type", s("object")),
                ("properties", field("properties").cloned().unwrap_or_else(|| obj([]))),
                ("required", field("required").cloned().unwrap_or(Value::Array(Vec::new()))),
            ]);
            for key in ["$defs", "definitions"] {
                if let Some(v) = field(key) {
                    input.set(key, v.clone());
                }
            }
            let name = str_at(tool, "name").unwrap_or("");
            let mut out = obj([("name", s(if is_oauth { to_claude_code_name(name) } else { name.to_owned() }))]);
            if let Some(d) = tool.get("description") {
                out.set("description", d.clone());
            }
            if eager {
                out.set("eager_input_streaming", Value::Bool(true));
            }
            out.set("input_schema", input);
            if let (Some(cc), true) = (cc, index == tools.len() - 1) {
                out.set("cache_control", cc.clone());
            }
            out
        })
        .collect()
}

fn header_lookup<'a>(model: &'a Value, opts: &'a StreamOptions, name: &str) -> Option<Option<&'a str>> {
    let mut found = None;
    if let Some(Value::Object(fields)) = model.get("headers") {
        for (k, v) in fields {
            if k.eq_ignore_ascii_case(name) {
                found = Some(v.as_str());
            }
        }
    }
    for (k, v) in &opts.headers {
        if k.eq_ignore_ascii_case(name) {
            found = Some(v.as_deref());
        }
    }
    found
}

fn beta_features(model: &Value, opts: &StreamOptions, is_oauth: bool, has_tools: bool) -> Vec<String> {
    let mut features: Vec<String> = Vec::new();
    match header_lookup(model, opts, "anthropic-beta") {
        Some(None) => return features,
        Some(Some(configured)) => features.extend(configured.split(',').map(|f| js_trim(f).to_owned()).filter(|f| !f.is_empty())),
        None => {
            if is_oauth {
                features.extend(["claude-code-20250219".to_owned(), "oauth-2025-04-20".to_owned()]);
            }
            if has_tools && !compat_flag(model, "supportsEagerToolInputStreaming", true) {
                features.push(FINE_GRAINED_TOOL_STREAMING_BETA.to_owned());
            }
            if model.get("reasoning").is_some_and(Value::truthy)
                && opts.thinking_enabled == Some(true)
                && opts.interleaved_thinking.unwrap_or(true)
                && !compat_flag(model, "forceAdaptiveThinking", false)
            {
                features.push(INTERLEAVED_THINKING_BETA.to_owned());
            }
            if model.get("compat").and_then(|c| c.get("allowedFallbackModels")).and_then(Value::as_array).is_some_and(|a| !a.is_empty()) {
                features.push(SERVER_SIDE_FALLBACK_BETA.to_owned());
            }
        }
    }
    let mut seen = Vec::new();
    features.retain(|f| {
        let fresh = !seen.contains(f);
        seen.push(f.clone());
        fresh
    });
    features
}

/// Model features this port does not implement fail the request instead of sending a body that differs from pi's.
fn reject_unported(model: &Value, tools: &[Value]) -> Result<(), String> {
    if compat_flag(model, "supportsMidConvoEffort", false) {
        return Err("Model uses managed effort messages (supportsMidConvoEffort), which the Rust anthropic provider does not support yet".into());
    }
    if compat_flag(model, "supportsMidConvoSystemMessages", false) && compat_flag(model, "supportsMidConvoToolChanges", false) && !tools.is_empty() {
        return Err("Model uses native tool changes (supportsMidConvoToolChanges), which the Rust anthropic provider does not support yet".into());
    }
    if tools.iter().any(|t| !is_unset(t.get("constrainedSampling"))) {
        return Err("Tools with constrainedSampling are not supported by the Rust anthropic provider yet".into());
    }
    Ok(())
}

pub fn build_params(model: &Value, ctx: &Context, is_oauth: bool, opts: &StreamOptions) -> Result<BuiltRequest, String> {
    reject_unported(model, &ctx.tools)?;
    let cc = cache_control(model, opts);
    let target = TargetModel {
        provider: str_at(model, "provider").unwrap_or(""),
        api: str_at(model, "api").unwrap_or(""),
        id: str_at(model, "id").unwrap_or(""),
        vision: model.get("input").and_then(Value::as_array).is_some_and(|a| a.iter().any(|v| v.as_str() == Some("image"))),
    };
    let transformed = transform_messages(&ctx.messages, &target, &|id| normalize_tool_call_id(id));
    let messages = convert_messages(&transformed, is_oauth, cc.as_ref());
    let thinking_disabled = model.get("reasoning").is_some_and(Value::truthy)
        && opts.thinking_enabled == Some(false)
        && !matches!(model.get("thinkingLevelMap").and_then(|m| m.get("off")), Some(Value::Null));
    let betas = beta_features(model, opts, is_oauth, !ctx.tools.is_empty());

    let mut params = obj([
        ("model", model.get("id").cloned().unwrap_or(Value::Null)),
        ("messages", Value::Array(messages)),
        ("max_tokens", opts.max_tokens.map_or_else(|| model.get("maxTokens").cloned().unwrap_or(Value::Null), num)),
        ("stream", Value::Bool(true)),
    ]);

    let system_text = ctx.system_prompt.as_deref().filter(|t| !t.is_empty());
    let system_block = |text: &str| {
        let mut b = text_block(text);
        if let Some(cc) = &cc {
            b.set("cache_control", cc.clone());
        }
        b
    };
    if is_oauth {
        let mut blocks = vec![system_block("You are Claude Code, Anthropic's official CLI for Claude.")];
        blocks.extend(system_text.map(system_block));
        params.set("system", Value::Array(blocks));
    } else if let Some(text) = system_text {
        params.set("system", Value::Array(vec![system_block(text)]));
    }

    if let Some(t) = opts.temperature
        && opts.thinking_enabled != Some(true)
        && compat_flag(model, "supportsTemperature", true)
    {
        params.set("temperature", num(t));
    }

    let tool_cc = if compat_flag(model, "supportsCacheControlOnTools", true) { cc.as_ref() } else { None };
    if !ctx.tools.is_empty() {
        params.set("tools", Value::Array(convert_tools(&ctx.tools, is_oauth, compat_flag(model, "supportsEagerToolInputStreaming", true), tool_cc)));
    }

    if thinking_disabled {
        params.set("thinking", obj([("type", s("disabled"))]));
    } else if model.get("reasoning").is_some_and(Value::truthy) && opts.thinking_enabled == Some(true) {
        let display = s(opts.thinking_display.as_deref().unwrap_or("summarized"));
        if compat_flag(model, "forceAdaptiveThinking", false) {
            params.set("thinking", obj([("type", s("adaptive")), ("display", display)]));
            if let Some(effort) = opts.effort.as_deref().filter(|e| !e.is_empty()) {
                params.set("output_config", obj([("effort", s(effort))]));
            }
        } else {
            let budget = opts.thinking_budget_tokens.filter(|b| *b != 0.0 && !b.is_nan()).unwrap_or(1024.0);
            params.set("thinking", obj([("type", s("enabled")), ("budget_tokens", num(budget)), ("display", display)]));
        }
    }

    if let Some(user_id) = &opts.metadata_user_id {
        params.set("metadata", obj([("user_id", s(user_id.as_str()))]));
    }
    match &opts.tool_choice {
        Some(Value::String(kind)) => params.set("tool_choice", obj([("type", s(kind.as_str()))])),
        Some(other @ Value::Object(_)) => params.set("tool_choice", other.clone()),
        _ => {}
    }
    if let Some(fallbacks) = model.get("compat").and_then(|c| c.get("allowedFallbackModels")).and_then(Value::as_array).filter(|a| !a.is_empty()) {
        let list = fallbacks.iter().map(|f| obj([("model", f.get("model").cloned().unwrap_or(Value::Null))])).collect();
        params.set("fallbacks", Value::Array(list));
    }
    Ok(BuiltRequest { body: params, betas, tools: ctx.tools.clone() })
}

/// Headers in the order the SDK merges them; later sources win, `null` removes.
pub fn build_headers(model: &Value, api_key: Option<&str>, opts: &StreamOptions, betas: &[String], is_oauth: bool) -> Vec<(String, String)> {
    let mut merged: Vec<(String, String)> = Vec::new();
    let mut put = |name: &str, value: Option<&str>| {
        merged.retain(|(k, _)| !k.eq_ignore_ascii_case(name));
        if let Some(v) = value {
            merged.push((name.to_owned(), v.to_owned()));
        }
    };
    put("accept", Some("application/json"));
    put("user-agent", Some(concat!("pi/1.5.2 (rust; pegasus-agent/", env!("CARGO_PKG_VERSION"), ")")));
    put("anthropic-version", Some("2023-06-01"));
    put("content-type", Some("application/json"));
    match api_key {
        Some(key) if is_oauth => put("authorization", Some(&format!("Bearer {key}"))),
        Some(key) => put("x-api-key", Some(key)),
        None => {}
    }
    put("anthropic-dangerous-direct-browser-access", Some("true"));
    if is_oauth {
        put("user-agent", Some(&format!("claude-cli/{CLAUDE_CODE_VERSION}")));
        put("x-app", Some("cli"));
    }
    if let Some(Value::Object(fields)) = model.get("headers") {
        for (k, v) in fields {
            put(k, v.as_str());
        }
    }
    for (k, v) in &opts.headers {
        put(k, v.as_deref());
    }
    if !betas.is_empty() {
        put("anthropic-beta", Some(&betas.join(",")));
    }
    merged
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_code_names_round_trip_case_insensitively() {
        assert_eq!(to_claude_code_name("bash"), "Bash");
        assert_eq!(to_claude_code_name("custom"), "custom");
        let tools = [obj([("name", s("bash"))])];
        assert_eq!(from_claude_code_name("Bash", &tools), "bash");
        assert_eq!(from_claude_code_name("Read", &tools), "Read");
    }

    #[test]
    fn tool_ids_are_normalized_to_anthropic_pattern() {
        assert_eq!(normalize_tool_call_id("call|a b/1"), "call_a_b_1");
        assert_eq!(normalize_tool_call_id(&"x".repeat(80)).len(), 64);
    }

    #[test]
    fn unported_model_features_fail_closed() {
        let model = Value::parse(r#"{"compat":{"supportsMidConvoEffort":true}}"#).unwrap();
        assert!(reject_unported(&model, &[]).unwrap_err().contains("supportsMidConvoEffort"));
        let tool = Value::parse(r#"{"name":"t","constrainedSampling":{"type":"json_schema"}}"#).unwrap();
        assert!(reject_unported(&Value::Null, &[tool]).is_err());
    }
}
