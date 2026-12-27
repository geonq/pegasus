use tokio::sync::mpsc::UnboundedSender;

use super::http::{self, Failure};
use super::responses_stream::Responses;
use super::{Context, OpenAiOptions, Out, base_headers, client_api_key, clamp_prompt_cache_key, clamp_thinking_level, compat_bool, compat_value, finish_event, js_text, join_url, merge_sampling, assign_sampling, put_header, resolve_cache_retention, sdk_headers, short_hash, text_or, thinking_level, thinking_string, tools_fail_closed, unported_compat};
use crate::providers::anthropic::Event;
use crate::providers::transform::{TargetModel, transform_messages};
use crate::providers::v8json::v8_json_error;
use crate::providers::{num, obj, s, str_at};
use crate::session::Value;

const TOOL_CALL_PROVIDERS: [&str; 3] = ["openai", "openai-codex", "opencode"];
pub(super) const MIN_OUTPUT_TOKENS: f64 = 16.0;
const CHATGPT_USAGE_URL: &str = "https://chatgpt.com/settings/usage";
const CHATGPT_WORKSPACE_LIMIT_HINT: &str = "You've reached your ChatGPT workspace's usage limit. Ask your workspace admin to increase it at admin.openai.com \u{2192} Workspace \u{2192} Usage limits.";

pub(super) const UNPORTED_COMPAT: [&str; 6] = [
    "supportsMidConvoSystemMessages",
    "supportsAdditionalTools",
    "supportsToolSearch",
    "supportsOpenAIGrammarTools",
    "supportsExplicitPromptCacheMode",
    "supportsMidConvoEffort",
];

fn normalize_id_part(part: &str) -> String {
    let mut sanitized = super::sanitize_id_units(part);
    sanitized.truncate(64);
    sanitized.trim_end_matches('_').to_owned()
}

fn parse_text_signature(signature: Option<&str>) -> Option<(String, Option<String>)> {
    let signature = signature.filter(|t| !t.is_empty())?;
    if signature.starts_with('{')
        && let Ok(parsed) = Value::parse(signature)
        && parsed.get("v").and_then(Value::as_f64) == Some(1.0)
        && let Some(id) = str_at(&parsed, "id")
    {
        let phase = str_at(&parsed, "phase").filter(|p| matches!(*p, "commentary" | "final_answer")).map(str::to_owned);
        return Some((id.to_owned(), phase));
    }
    Some((signature.to_owned(), None))
}

fn data_url(image: &Value) -> String {
    format!("data:{};base64,{}", js_text(image.get("mimeType")), js_text(image.get("data")))
}

fn tool_output(model: &Value, content: &[Value]) -> Value {
    let texts: Vec<&str> = content.iter().filter(|c| str_at(c, "type") == Some("text")).map(|c| text_or(c.get("text"))).collect();
    let text = texts.join("\n");
    let images: Vec<&Value> = content.iter().filter(|c| str_at(c, "type") == Some("image")).collect();
    let has_text = !crate::providers::js_trim(&text).is_empty();
    let vision = model.get("input").and_then(Value::as_array).is_some_and(|i| i.iter().any(|x| x.as_str() == Some("image")));
    if images.is_empty() || !vision {
        return s(if has_text { text } else if !images.is_empty() { "(see attached image)".to_owned() } else { "(no tool output)".to_owned() });
    }
    let mut output = Vec::new();
    if has_text {
        output.push(obj([("type", s("input_text")), ("text", s(text))]));
    }
    for image in images {
        output.push(obj([("type", s("input_image")), ("detail", s("auto")), ("image_url", s(data_url(image)))]));
    }
    Value::Array(output)
}

pub(super) fn request_tools(ctx: &Context) -> Vec<Value> {
    let mut tools: Vec<Value> = Vec::new();
    for tool in &ctx.tools {
        let name = str_at(tool, "name");
        match tools.iter_mut().find(|t| str_at(t, "name") == name) {
            Some(slot) => *slot = tool.clone(),
            None => tools.push(tool.clone()),
        }
    }
    tools
}

pub(super) fn convert_tools(tools: &[Value], strict: &Value, supports_strict: bool) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            let mut function = obj([("type", s("function")), ("name", tool.get("name").cloned().unwrap_or(Value::Null))]);
            if let Some(d) = tool.get("description") {
                function.set("description", d.clone());
            }
            if let Some(p) = tool.get("parameters") {
                function.set("parameters", p.clone());
            }
            if supports_strict {
                function.set("strict", strict.clone());
            }
            function
        })
        .collect()
}

pub(super) fn convert_messages(model: &Value, ctx: &Context) -> Result<Vec<Value>, String> {
    let provider = str_at(model, "provider").unwrap_or("");
    let api = str_at(model, "api").unwrap_or("");
    let model_id = str_at(model, "id").unwrap_or("");
    let vision = model.get("input").and_then(Value::as_array).is_some_and(|i| i.iter().any(|x| x.as_str() == Some("image")));
    let normalize = |id: &str, source: &Value| -> String {
        if !TOOL_CALL_PROVIDERS.contains(&provider) || !id.contains('|') {
            return normalize_id_part(id);
        }
        let mut parts = id.split('|');
        let call_id = normalize_id_part(parts.next().unwrap_or(""));
        let item_id = parts.next().unwrap_or("");
        let foreign = str_at(source, "provider") != Some(provider) || str_at(source, "api") != Some(api);
        let mut item = if foreign {
            let mut h = format!("fc_{}", short_hash(item_id));
            h.truncate(64);
            h
        } else {
            normalize_id_part(item_id)
        };
        if !item.starts_with("fc_") {
            item = normalize_id_part(&format!("fc_{item}"));
        }
        format!("{call_id}|{item}")
    };
    let target = TargetModel { provider, api, id: model_id, vision };
    let transformed = transform_messages(&ctx.messages, &target, &normalize);
    let instruction_role = if model.get("reasoning").is_some_and(Value::truthy) && compat_value(model, "supportsDeveloperRole").and_then(Value::as_bool) != Some(false) {
        "developer"
    } else {
        "system"
    };
    let mut messages = Vec::new();
    if let Some(prompt) = ctx.system_prompt.as_deref().filter(|p| !p.is_empty()) {
        messages.push(obj([("role", s(instruction_role)), ("content", s(prompt))]));
    }
    let mut msg_index = 0usize;
    for msg in &transformed {
        match str_at(msg, "role") {
            Some("user") => {
                match msg.get("content") {
                    Some(Value::String(text)) => {
                        messages.push(obj([("role", s("user")), ("content", Value::Array(vec![obj([("type", s("input_text")), ("text", s(text.as_str()))])]))]));
                    }
                    other => {
                        let items = other.and_then(Value::as_array).map_or(&[][..], |a| a.as_slice());
                        let content: Vec<Value> = items
                            .iter()
                            .map(|item| {
                                if str_at(item, "type") == Some("text") {
                                    obj([("type", s("input_text")), ("text", s(js_text(item.get("text"))))])
                                } else {
                                    obj([("type", s("input_image")), ("detail", s("auto")), ("image_url", s(data_url(item)))])
                                }
                            })
                            .collect();
                        if content.is_empty() {
                            continue;
                        }
                        messages.push(obj([("role", s("user")), ("content", Value::Array(content))]));
                    }
                }
            }
            Some("assistant") => {
                let same_provider_api = str_at(msg, "provider") == Some(provider) && str_at(msg, "api") == Some(api);
                let same_model = same_provider_api && str_at(msg, "model") == Some(model_id);
                let different_model = same_provider_api && !same_model;
                let mut output = Vec::new();
                let mut text_index = 0usize;
                for block in msg.get("content").and_then(Value::as_array).map_or(&[][..], |a| a.as_slice()) {
                    match str_at(block, "type") {
                        Some("thinking") => {
                            if let Some(sig) = block.get("thinkingSignature").filter(|v| v.truthy()) {
                                let text = js_text(Some(sig));
                                match Value::parse(&text) {
                                    Ok(item) => output.push(item),
                                    Err(_) => return Err(v8_json_error(&text).unwrap_or_else(|| "Unexpected token in JSON".to_owned())),
                                }
                            }
                        }
                        Some("text") => {
                            let parsed = parse_text_signature(str_at(block, "textSignature"));
                            let fallback = if text_index == 0 { format!("msg_pi_{msg_index}") } else { format!("msg_pi_{msg_index}_{text_index}") };
                            text_index += 1;
                            let id = match parsed.as_ref().map(|p| p.0.as_str()).filter(|i| !i.is_empty()) {
                                None => fallback,
                                Some(id) if id.encode_utf16().count() > 64 => format!("msg_{}", short_hash(id)),
                                Some(id) => id.to_owned(),
                            };
                            let mut item = obj([
                                ("type", s("message")),
                                ("role", s("assistant")),
                                ("content", Value::Array(vec![obj([("type", s("output_text")), ("text", s(js_text(block.get("text")))), ("annotations", Value::Array(vec![]))])])),
                                ("status", s("completed")),
                                ("id", s(id)),
                            ]);
                            if let Some(phase) = parsed.and_then(|p| p.1) {
                                item.set("phase", s(phase));
                            }
                            output.push(item);
                        }
                        Some("toolCall") => {
                            let id = js_text(block.get("id"));
                            let mut parts = id.split('|');
                            let call_id = parts.next().unwrap_or("");
                            let item_id = parts.next().filter(|i| i.starts_with("fc_") && !different_model);
                            let mut call = obj([("type", s("function_call"))]);
                            if let Some(item) = item_id {
                                call.set("id", s(item));
                            }
                            call.set("call_id", s(call_id));
                            call.set("name", block.get("name").cloned().unwrap_or(Value::Null));
                            call.set("status", s("completed"));
                            if same_model && let Some(ns) = block.get("namespace") {
                                call.set("namespace", ns.clone());
                            }
                            if let Some(args) = block.get("arguments") {
                                call.set("arguments", s(args.to_js_string()));
                            }
                            output.push(call);
                        }
                        _ => {}
                    }
                }
                if output.is_empty() {
                    continue;
                }
                messages.extend(output);
            }
            Some("toolResult") => {
                let id = js_text(msg.get("toolCallId"));
                let call_id = id.split('|').next().unwrap_or("");
                let content = msg.get("content").and_then(Value::as_array).map_or(&[][..], |a| a.as_slice());
                messages.push(obj([("type", s("function_call_output")), ("call_id", s(call_id)), ("output", tool_output(model, content))]));
            }
            _ => {}
        }
        msg_index += 1;
    }
    Ok(messages)
}

fn is_chatgpt_sign_in(model: &Value, api_key: Option<&str>) -> bool {
    str_at(model, "provider") == Some("openai") && str_at(model, "baseUrl") == Some("https://api.openai.com/v1") && api_key.is_some_and(|k| !k.starts_with("sk-"))
}

fn guard(model: &Value, ctx: &Context) -> Option<String> {
    tools_fail_closed(ctx)
        .or_else(|| unported_compat(model, &UNPORTED_COMPAT))
        .or_else(|| (str_at(model, "provider") == Some("github-copilot")).then(|| "The github-copilot provider is not ported to the Rust OpenAI clients yet".to_owned()))
}

fn build_params(model: &Value, ctx: &Context, opts: &OpenAiOptions) -> Result<Value, String> {
    let tools = request_tools(ctx);
    let supports_strict = compat_bool(model, "supportsStrictMode", false);
    let input = convert_messages(model, ctx)?;
    let retention = resolve_cache_retention(opts);
    let send_key = retention != "none" && compat_value(model, "promptCacheKeyMode").and_then(Value::as_str) != Some("disabled");
    let omit = is_chatgpt_sign_in(model, opts.api_key.as_deref());
    let mut params = obj([("model", model.get("id").cloned().unwrap_or(Value::Null)), ("input", Value::Array(input)), ("stream", Value::Bool(true))]);
    if send_key && let Some(session) = opts.session_id.as_deref() {
        params.set("prompt_cache_key", s(clamp_prompt_cache_key(session)));
    }
    if !omit && retention == "long" && compat_bool(model, "supportsLongCacheRetention", true) {
        params.set("prompt_cache_retention", s("24h"));
    }
    params.set("store", Value::Bool(false));
    if let Some(max) = opts.max_tokens.filter(|m| *m != 0.0 && !m.is_nan())
        && compat_bool(model, "supportsMaxOutputTokens", true)
        && !omit
    {
        params.set("max_output_tokens", num(max.max(MIN_OUTPUT_TOKENS)));
    }
    if let Some(t) = opts.temperature.filter(|_| !omit) {
        params.set("temperature", num(t));
    }
    if let Some(tier) = &opts.service_tier {
        params.set("service_tier", s(tier.as_str()));
    }
    if !tools.is_empty() {
        params.set("tools", Value::Array(convert_tools(&tools, &Value::Bool(false), supports_strict)));
    }
    if let Some(choice) = &opts.tool_choice {
        params.set("tool_choice", choice.clone());
    }
    let effort = opts.reasoning_effort.clone().or_else(|| opts.reasoning_summary.as_ref().filter(|x| !x.is_empty()).map(|_| "medium".to_owned()));
    if model.get("reasoning").is_some_and(Value::truthy) {
        if let Some(effort) = effort.as_deref() {
            let requested = match opts.reasoning_effort.as_deref() {
                Some(e) => thinking_string(model, e).unwrap_or_else(|| e.to_owned()),
                None => effort.to_owned(),
            };
            let summary = opts.reasoning_summary.clone().filter(|x| !x.is_empty()).unwrap_or_else(|| "auto".to_owned());
            params.set("reasoning", obj([("effort", s(requested)), ("summary", s(summary))]));
            params.set("include", Value::Array(vec![s("reasoning.encrypted_content")]));
        } else if str_at(model, "provider") != Some("github-copilot") && thinking_level(model, "off") != Some(Value::Null) {
            let off = thinking_string(model, "off").unwrap_or_else(|| "none".to_owned());
            params.set("reasoning", obj([("effort", s(off))]));
        }
        if str_at(model, "provider") == Some("xai") {
            params.set("include", Value::Array(vec![s("reasoning.encrypted_content")]));
        }
    }
    let level = effort.as_deref().unwrap_or("off");
    assign_sampling(&mut params, merge_sampling(model, level, opts.sampling_params.as_ref()));
    let _ = clamp_thinking_level;
    Ok(params)
}

fn request_headers(model: &Value, opts: &OpenAiOptions, api_key: &str) -> Vec<(String, String)> {
    let mut ours = base_headers(model);
    let affinity = compat_value(model, "sessionAffinityFormat").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| {
        if str_at(model, "provider") == Some("openrouter") || str_at(model, "baseUrl").is_some_and(|b| b.contains("openrouter.ai")) { "openrouter".to_owned() } else { "openai".to_owned() }
    });
    if retention_session(opts).is_some() {
        let session = retention_session(opts).unwrap_or_default();
        if affinity == "openrouter" {
            put_header(&mut ours, "x-session-id", Some(&session));
        } else {
            if affinity == "openai" {
                put_header(&mut ours, "session-id", Some(&session));
            }
            put_header(&mut ours, "x-client-request-id", Some(&session));
        }
    }
    sdk_headers(api_key, ours.into_iter().map(|(k, v)| (k, Some(v))).chain(opts.headers.iter().cloned()).collect())
}

fn retention_session(opts: &OpenAiOptions) -> Option<String> {
    if resolve_cache_retention(opts) == "none" { None } else { opts.session_id.clone().filter(|s| !s.is_empty()) }
}

fn decorate(message: String) -> String {
    if message.contains("subscription_sharing_usage_limit_exceeded") {
        format!("{message}\nCheck your ChatGPT usage: {CHATGPT_USAGE_URL}")
    } else if message.contains("subscription_sharing_workplace_individual_usage_limit_exceeded") {
        format!("{message}\n{CHATGPT_WORKSPACE_LIMIT_HINT}")
    } else {
        message
    }
}

async fn run(http: &reqwest::Client, model: &Value, ctx: &Context, opts: &OpenAiOptions, out: &mut Out) -> Result<(), Failure> {
    let api_key = client_api_key(model, opts).map_err(Failure::plain)?;
    if let Some(message) = guard(model, ctx) {
        return Err(Failure::plain(message));
    }
    let params = build_params(model, ctx, opts).map_err(Failure::plain)?;
    let url = join_url(&opts.base_url(model), "/responses");
    let headers = request_headers(model, opts, &api_key);
    let response = http::post(http, &url, &headers, &params.to_js_string(), opts).await?;
    out.emit(Event::Start);
    let mut state = Responses::new(model, opts.service_tier.clone(), false);
    http::read_messages(response, opts, |event| state.process(out, &event)).await?;
    state.finish(out)?;
    if http::is_cancelled(opts) {
        return Err(Failure::plain(http::ABORTED));
    }
    match out.stop_reason() {
        "pending" => Err(Failure::plain("OpenAI Responses stream ended without a stop reason")),
        "aborted" | "error" => {
            let message = str_at(&out.output, "errorMessage").filter(|m| !m.is_empty()).unwrap_or("An unknown error occurred").to_owned();
            Err(Failure::plain(message))
        }
        _ => Ok(()),
    }
}

pub async fn stream(http: &reqwest::Client, model: &Value, ctx: &Context, opts: &OpenAiOptions, tx: UnboundedSender<Event>) -> Value {
    let mut out = Out::new(model, tx);
    let result = run(http, model, ctx, opts, &mut out).await;
    let provider = str_at(model, "provider").unwrap_or("undefined");
    let prefix = format!("{} API error", if provider == "openai" { "OpenAI" } else { provider });
    finish_event(out, opts, result, Some(&prefix), false, decorate)
}
