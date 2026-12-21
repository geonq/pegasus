use tokio::sync::mpsc::UnboundedSender;

use super::completions_stream::Completions;
use super::http::{self, Failure};
use super::{Context, OpenAiOptions, Out, assign_sampling, base_headers, clamp_prompt_cache_key, client_api_key, compat_bool, compat_value, finish_event, join_url, merge_sampling, put_header, resolve_cache_retention, sanitize_id_units, sdk_headers, short_hash, text_or, thinking_level, thinking_string};
use crate::providers::anthropic::Event;
use crate::providers::transform::{TargetModel, transform_messages};
use crate::providers::{num, obj, s, str_at};
use crate::session::Value;

pub(super) struct Compat {
    supports_store: bool,
    supports_developer_role: bool,
    supports_reasoning_effort: bool,
    supports_usage_in_streaming: bool,
    pub supports_finish_reason: bool,
    max_tokens_field: String,
    requires_tool_result_name: bool,
    requires_assistant_after_tool_result: bool,
    requires_non_null_assistant_content: bool,
    requires_tools_with_tool_history: bool,
    requires_thinking_as_text: bool,
    requires_reasoning_content: bool,
    thinking_format: String,
    supports_strict_mode: bool,
    send_session_affinity_headers: bool,
    session_affinity_format: String,
    supports_long_cache_retention: bool,
}

fn host_has(model: &Value, needle: &str) -> bool {
    str_at(model, "baseUrl").is_some_and(|b| b.contains(needle))
}

fn is_provider(model: &Value, names: &[&str]) -> bool {
    str_at(model, "provider").is_some_and(|p| names.contains(&p))
}

fn is_openrouter(model: &Value) -> bool {
    is_provider(model, &["openrouter"]) || host_has(model, "openrouter.ai")
}

fn detect(model: &Value) -> Compat {
    let base_lower = str_at(model, "baseUrl").unwrap_or("").to_lowercase();
    let id = str_at(model, "id").unwrap_or("");
    let zai = is_provider(model, &["zai", "zai-coding-cn"]) || host_has(model, "api.z.ai") || host_has(model, "open.bigmodel.cn");
    let together = is_provider(model, &["together"]) || host_has(model, "api.together.ai") || host_has(model, "api.together.xyz");
    let moonshot = is_provider(model, &["moonshotai", "moonshotai-cn"]) || host_has(model, "api.moonshot.");
    let openrouter = is_openrouter(model);
    let cloudflare_workers = is_provider(model, &["cloudflare-workers-ai"]) || host_has(model, "api.cloudflare.com");
    let cloudflare_gateway = is_provider(model, &["cloudflare-ai-gateway"]) || host_has(model, "gateway.ai.cloudflare.com");
    let nvidia = is_provider(model, &["nvidia"]) || host_has(model, "integrate.api.nvidia.com");
    let ant_ling = is_provider(model, &["ant-ling"]) || host_has(model, "api.ant-ling.com");
    let cerebras = is_provider(model, &["cerebras"]) || host_has(model, "cerebras.ai");
    let deepseek = is_provider(model, &["deepseek"]) || base_lower.contains("deepseek.com");
    let grok = is_provider(model, &["xai"]) || host_has(model, "api.x.ai");
    let non_standard = nvidia
        || cerebras
        || grok
        || together
        || host_has(model, "chutes.ai")
        || deepseek
        || zai
        || moonshot
        || is_provider(model, &["opencode"])
        || host_has(model, "opencode.ai")
        || cloudflare_workers
        || cloudflare_gateway
        || ant_ling;
    let use_max_tokens = host_has(model, "chutes.ai") || deepseek || moonshot || cloudflare_gateway || together || nvidia || ant_ling || zai;
    let openrouter_developer = openrouter && (id.starts_with("anthropic/") || id.starts_with("openai/"));
    let thinking_format = if deepseek {
        "deepseek"
    } else if zai {
        "zai"
    } else if together {
        "together"
    } else if ant_ling {
        "ant-ling"
    } else if openrouter {
        "openrouter"
    } else {
        "openai"
    };
    Compat {
        supports_store: !non_standard,
        supports_developer_role: openrouter_developer || (!non_standard && !openrouter),
        supports_reasoning_effort: !grok && !zai && !moonshot && !together && !cloudflare_gateway && !nvidia && !ant_ling,
        supports_usage_in_streaming: true,
        supports_finish_reason: true,
        max_tokens_field: if use_max_tokens { "max_tokens" } else { "max_completion_tokens" }.to_owned(),
        requires_tool_result_name: false,
        requires_assistant_after_tool_result: false,
        requires_non_null_assistant_content: false,
        requires_tools_with_tool_history: false,
        requires_thinking_as_text: false,
        requires_reasoning_content: deepseek,
        thinking_format: thinking_format.to_owned(),
        supports_strict_mode: false,
        send_session_affinity_headers: openrouter,
        session_affinity_format: if openrouter { "openrouter" } else { "openai" }.to_owned(),
        supports_long_cache_retention: !(together || cloudflare_workers || cloudflare_gateway || nvidia || ant_ling),
    }
}

pub(super) fn compat(model: &Value) -> Compat {
    let d = detect(model);
    let text = |key: &str, default: String| compat_value(model, key).and_then(Value::as_str).map_or(default, str::to_owned);
    Compat {
        supports_store: compat_bool(model, "supportsStore", d.supports_store),
        supports_developer_role: compat_bool(model, "supportsDeveloperRole", d.supports_developer_role),
        supports_reasoning_effort: compat_bool(model, "supportsReasoningEffort", d.supports_reasoning_effort),
        supports_usage_in_streaming: compat_bool(model, "supportsUsageInStreaming", d.supports_usage_in_streaming),
        supports_finish_reason: compat_bool(model, "supportsFinishReason", d.supports_finish_reason),
        max_tokens_field: text("maxTokensField", d.max_tokens_field),
        requires_tool_result_name: compat_bool(model, "requiresToolResultName", d.requires_tool_result_name),
        requires_assistant_after_tool_result: compat_bool(model, "requiresAssistantAfterToolResult", d.requires_assistant_after_tool_result),
        requires_non_null_assistant_content: compat_bool(model, "requiresNonNullAssistantContent", d.requires_non_null_assistant_content),
        requires_tools_with_tool_history: compat_bool(model, "requiresToolsWithToolHistory", d.requires_tools_with_tool_history),
        requires_thinking_as_text: compat_bool(model, "requiresThinkingAsText", d.requires_thinking_as_text),
        requires_reasoning_content: compat_bool(model, "requiresReasoningContentOnAssistantMessages", d.requires_reasoning_content),
        thinking_format: text("thinkingFormat", d.thinking_format),
        supports_strict_mode: compat_bool(model, "supportsStrictMode", d.supports_strict_mode),
        send_session_affinity_headers: compat_bool(model, "sendSessionAffinityHeaders", d.send_session_affinity_headers),
        session_affinity_format: text("sessionAffinityFormat", d.session_affinity_format),
        supports_long_cache_retention: compat_bool(model, "supportsLongCacheRetention", d.supports_long_cache_retention),
    }
}

const UNPORTED_COMPAT: [&str; 10] = [
    "supportsMidConvoSystemMessages",
    "supportsMidConvoToolAdditions",
    "supportsOpenAIGrammarTools",
    "cacheControlFormat",
    "vllmPriority",
    "zaiToolStream",
    "supportsThinkingTokenBudget",
    "thinkingTokenBudgetField",
    "openRouterRouting",
    "vercelGatewayRouting",
];

fn guard(model: &Value, ctx: &Context, compat: &Compat) -> Option<String> {
    super::tools_fail_closed(ctx)
        .or_else(|| super::unported_compat(model, &UNPORTED_COMPAT))
        .or_else(|| is_openrouter(model).then(|| "OpenRouter is not ported to the Rust OpenAI clients yet".to_owned()))
        .or_else(|| is_provider(model, &["github-copilot", "opencode-go"]).then(|| "This provider is not ported to the Rust OpenAI clients yet".to_owned()))
        .or_else(|| {
            matches!(compat.thinking_format.as_str(), "qwen-chat-template" | "chat-template" | "baseten")
                .then(|| format!("Thinking format {} is not ported to the Rust OpenAI clients yet", compat.thinking_format))
        })
}

fn utf16_prefix(text: &str, units: usize) -> String {
    let all: Vec<u16> = text.encode_utf16().collect();
    String::from_utf16_lossy(&all[..units.min(all.len())])
}

fn normalize_tool_call_id(model: &Value, id: &str) -> String {
    if let Some((call, item)) = id.split_once('|') {
        let call = sanitize_id_units(call);
        let item = sanitize_id_units(item);
        let combined = if item.is_empty() { call.clone() } else { format!("{call}_{item}") };
        if combined.encode_utf16().count() <= 40 {
            return combined;
        }
        let hash: String = short_hash(id).chars().take(8).collect();
        let prefix = utf16_prefix(&call, 40usize.saturating_sub(hash.len() + 1).max(1));
        return format!("{prefix}_{hash}");
    }
    if str_at(model, "provider") == Some("openai") { utf16_prefix(id, 40) } else { id.to_owned() }
}

fn valid_common(d: &Value) -> bool {
    let ok = |k: &str, f: fn(&Value) -> bool| d.get(k).is_none_or(f);
    ok("id", |v| matches!(v, Value::Null | Value::String(_))) && ok("format", |v| matches!(v, Value::String(_))) && ok("index", |v| matches!(v, Value::Number(_)))
}

pub(super) fn is_reasoning_detail(d: &Value) -> bool {
    if !matches!(d, Value::Object(_)) || !valid_common(d) {
        return false;
    }
    let is_str = |k: &str| matches!(d.get(k), Some(Value::String(_)));
    match str_at(d, "type") {
        Some("reasoning.summary") => is_str("summary"),
        Some("reasoning.encrypted") => is_str("data"),
        Some("reasoning.text") => is_str("text") && d.get("signature").is_none_or(|v| matches!(v, Value::Null | Value::String(_))),
        _ => false,
    }
}

fn parse_reasoning_details(signature: Option<&str>) -> Option<Vec<Value>> {
    let parsed = Value::parse(signature.filter(|t| !t.is_empty())?).ok()?;
    let items = parsed.as_array()?;
    (!items.is_empty() && items.iter().all(is_reasoning_detail)).then(|| items.clone())
}

fn parse_legacy_encrypted(signature: Option<&str>) -> Option<Value> {
    let parsed = Value::parse(signature.filter(|t| !t.is_empty())?).ok()?;
    let id_ok = str_at(&parsed, "id").is_some_and(|i| !i.is_empty());
    let data_ok = str_at(&parsed, "data").is_some_and(|d| !d.is_empty());
    (is_reasoning_detail(&parsed) && str_at(&parsed, "type") == Some("reasoning.encrypted") && id_ok && data_ok).then_some(parsed)
}

fn blocks_of<'a>(msg: &'a Value, kind: &str) -> Vec<&'a Value> {
    msg.get("content").and_then(Value::as_array).map_or_else(Vec::new, |c| c.iter().filter(|b| str_at(b, "type") == Some(kind)).collect())
}

fn image_url(image: &Value) -> Value {
    let url = format!("data:{};base64,{}", super::js_text(image.get("mimeType")), super::js_text(image.get("data")));
    obj([("type", s("image_url")), ("image_url", obj([("url", s(url))]))])
}

fn convert_assistant(model: &Value, msg: &Value, c: &Compat) -> Option<Value> {
    let empty = if c.requires_assistant_after_tool_result || c.requires_non_null_assistant_content { s("") } else { Value::Null };
    let mut assistant = obj([("role", s("assistant")), ("content", empty)]);
    let text_parts: Vec<Value> = blocks_of(msg, "text")
        .into_iter()
        .filter(|b| !crate::providers::js_trim(text_or(b.get("text"))).is_empty())
        .map(|b| obj([("type", s("text")), ("text", s(text_or(b.get("text"))))]))
        .collect();
    let text: String = text_parts.iter().map(|p| text_or(p.get("text"))).collect();
    let thinking = blocks_of(msg, "thinking");
    let calls = blocks_of(msg, "toolCall");
    let signed = thinking.iter().find_map(|b| parse_reasoning_details(str_at(b, "thinkingSignature")));
    let legacy: Vec<Value> = calls.iter().filter_map(|c| parse_legacy_encrypted(str_at(c, "thoughtSignature"))).collect();
    let preserved = signed.or_else(|| (!legacy.is_empty()).then_some(legacy));
    let non_empty: Vec<&&Value> = thinking.iter().filter(|b| !crate::providers::js_trim(text_or(b.get("thinking"))).is_empty()).collect();
    if !non_empty.is_empty() {
        if c.requires_thinking_as_text {
            let thinking_text = non_empty.iter().map(|b| text_or(b.get("thinking"))).collect::<Vec<_>>().join("\n\n");
            let mut parts = vec![obj([("type", s("text")), ("text", s(thinking_text))])];
            parts.extend(text_parts.clone());
            assistant.set("content", Value::Array(parts));
        } else {
            if !text.is_empty() {
                assistant.set("content", s(text.as_str()));
            }
            if preserved.is_none() {
                let mut signature = str_at(non_empty[0], "thinkingSignature").map(str::to_owned);
                if str_at(model, "provider") == Some("opencode-go") && signature.as_deref() == Some("reasoning") {
                    signature = Some("reasoning_content".to_owned());
                }
                if let Some(field) = signature.filter(|f| matches!(f.as_str(), "reasoning" | "reasoning_content" | "reasoning_text")) {
                    assistant.set(&field, s(non_empty.iter().map(|b| text_or(b.get("thinking"))).collect::<Vec<_>>().join("\n")));
                }
            }
        }
    } else if !text.is_empty() {
        assistant.set("content", s(text.as_str()));
    }
    if !calls.is_empty() {
        let list = calls
            .iter()
            .map(|tc| {
                let mut function = obj([("name", tc.get("name").cloned().unwrap_or(Value::Null))]);
                if let Some(args) = tc.get("arguments") {
                    function.set("arguments", s(args.to_js_string()));
                }
                obj([("id", tc.get("id").cloned().unwrap_or(Value::Null)), ("type", s("function")), ("function", function)])
            })
            .collect();
        assistant.set("tool_calls", Value::Array(list));
    }
    if let Some(details) = preserved {
        assistant.set("reasoning_details", Value::Array(details));
    }
    if c.requires_reasoning_content && model.get("reasoning").is_some_and(Value::truthy) && assistant.get("reasoning_content").is_none() {
        assistant.set("reasoning_content", s(""));
    }
    let has_content = match assistant.get("content") {
        Some(Value::String(t)) => !t.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        _ => false,
    };
    (has_content || assistant.get("tool_calls").is_some()).then_some(assistant)
}

fn convert_messages(model: &Value, ctx: &Context, c: &Compat) -> Vec<Value> {
    let vision = model.get("input").and_then(Value::as_array).is_some_and(|i| i.iter().any(|x| x.as_str() == Some("image")));
    let provider = str_at(model, "provider").unwrap_or("");
    let target = TargetModel { provider, api: str_at(model, "api").unwrap_or(""), id: str_at(model, "id").unwrap_or(""), vision };
    let transformed = transform_messages(&ctx.messages, &target, &|id, _| normalize_tool_call_id(model, id));
    let role = if model.get("reasoning").is_some_and(Value::truthy) && c.supports_developer_role { "developer" } else { "system" };
    let mut params = Vec::new();
    if let Some(prompt) = ctx.system_prompt.as_deref().filter(|p| !p.is_empty()) {
        params.push(obj([("role", s(role)), ("content", s(prompt))]));
    }
    let bridge = || obj([("role", s("assistant")), ("content", s("I have processed the tool results."))]);
    let mut last_role: Option<String> = None;
    let mut i = 0;
    while i < transformed.len() {
        let msg = &transformed[i];
        let msg_role = str_at(msg, "role").unwrap_or("").to_owned();
        if c.requires_assistant_after_tool_result && last_role.as_deref() == Some("toolResult") && msg_role == "user" {
            params.push(bridge());
        }
        match msg_role.as_str() {
            "user" => match msg.get("content") {
                Some(Value::String(text)) => params.push(obj([("role", s("user")), ("content", s(text.as_str()))])),
                other => {
                    let content: Vec<Value> = other
                        .and_then(Value::as_array)
                        .map_or(&[][..], |a| a.as_slice())
                        .iter()
                        .filter(|item| str_at(item, "type") != Some("text") || !text_or(item.get("text")).is_empty())
                        .map(|item| if str_at(item, "type") == Some("text") { obj([("type", s("text")), ("text", s(text_or(item.get("text"))))]) } else { image_url(item) })
                        .collect();
                    if content.is_empty() {
                        i += 1;
                        continue;
                    }
                    params.push(obj([("role", s("user")), ("content", Value::Array(content))]));
                }
            },
            "assistant" => {
                let Some(assistant) = convert_assistant(model, msg, c) else {
                    i += 1;
                    continue;
                };
                params.push(assistant);
            }
            "toolResult" => {
                let mut images = Vec::new();
                let mut j = i;
                while j < transformed.len() && str_at(&transformed[j], "role") == Some("toolResult") {
                    let tool = &transformed[j];
                    let content = tool.get("content").and_then(Value::as_array).map_or(&[][..], |a| a.as_slice());
                    let text = content.iter().filter(|b| str_at(b, "type") == Some("text")).map(|b| text_or(b.get("text"))).collect::<Vec<_>>().join("\n");
                    let has_images = content.iter().any(|b| str_at(b, "type") == Some("image"));
                    let shown = if !crate::providers::js_trim(&text).is_empty() { text } else if has_images { "(see attached image)".to_owned() } else { "(no tool output)".to_owned() };
                    let mut result = obj([("role", s("tool")), ("content", s(shown)), ("tool_call_id", tool.get("toolCallId").cloned().unwrap_or(Value::Null))]);
                    if c.requires_tool_result_name && let Some(name) = tool.get("toolName").filter(|n| n.truthy()) {
                        result.set("name", name.clone());
                    }
                    params.push(result);
                    if has_images && vision {
                        images.extend(content.iter().filter(|b| str_at(b, "type") == Some("image")).map(image_url));
                    }
                    j += 1;
                }
                i = j;
                if images.is_empty() {
                    last_role = Some("toolResult".to_owned());
                } else {
                    if c.requires_assistant_after_tool_result {
                        params.push(bridge());
                    }
                    let mut parts = vec![obj([("type", s("text")), ("text", s("Attached image(s) from tool result:"))])];
                    parts.extend(images);
                    params.push(obj([("role", s("user")), ("content", Value::Array(parts))]));
                    last_role = Some("user".to_owned());
                }
                continue;
            }
            _ => {}
        }
        last_role = Some(msg_role);
        i += 1;
    }
    params
}

fn convert_tools(tools: &[Value], c: &Compat) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            let mut function = obj([("name", tool.get("name").cloned().unwrap_or(Value::Null))]);
            if let Some(d) = tool.get("description") {
                function.set("description", d.clone());
            }
            if let Some(p) = tool.get("parameters") {
                function.set("parameters", p.clone());
            }
            if c.supports_strict_mode {
                function.set("strict", Value::Bool(false));
            }
            obj([("type", s("function")), ("function", function)])
        })
        .collect()
}

fn has_tool_history(ctx: &Context) -> bool {
    ctx.messages.iter().any(|m| {
        str_at(m, "role") == Some("toolResult") || (str_at(m, "role") == Some("assistant") && m.get("content").and_then(Value::as_array).is_some_and(|c| c.iter().any(|b| str_at(b, "type") == Some("toolCall"))))
    })
}

fn mapped_effort(model: &Value, effort: &str) -> Value {
    match thinking_level(model, effort) {
        Some(Value::Null) | None => s(effort),
        Some(v) => v,
    }
}

fn apply_thinking(params: &mut Value, model: &Value, opts: &OpenAiOptions, c: &Compat) {
    if !model.get("reasoning").is_some_and(Value::truthy) {
        return;
    }
    let effort = opts.reasoning_effort.as_deref().filter(|e| !e.is_empty());
    let off = thinking_level(model, "off");
    let off_allowed = off != Some(Value::Null);
    let effort_param = |params: &mut Value, key: &str, value: Value| {
        if matches!(value, Value::String(_)) {
            params.set(key, value);
        }
    };
    let strict_mapped = |effort: &str| match thinking_level(model, effort) {
        None => Some(s(effort)),
        Some(v) => Some(v),
    };
    match (c.thinking_format.as_str(), effort) {
        ("zai", _) => {
            params.set("thinking", if effort.is_some() { obj([("type", s("enabled")), ("clear_thinking", Value::Bool(false))]) } else { obj([("type", s("disabled"))]) });
            if let Some(e) = effort.filter(|_| c.supports_reasoning_effort) {
                effort_param(params, "reasoning_effort", strict_mapped(e).unwrap_or(Value::Null));
            }
        }
        ("qwen", _) => {
            params.set("enable_thinking", Value::Bool(effort.is_some()));
            if let Some(e) = effort.filter(|_| c.supports_reasoning_effort) {
                effort_param(params, "reasoning_effort", mapped_effort(model, e));
            }
        }
        ("deepseek", _) => {
            if effort.is_some() {
                params.set("thinking", obj([("type", s("enabled"))]));
            } else if off_allowed {
                params.set("thinking", obj([("type", s("disabled"))]));
            }
            if let Some(e) = effort.filter(|_| c.supports_reasoning_effort) {
                params.set("reasoning_effort", mapped_effort(model, e));
            }
        }
        ("openrouter", _) => {
            if let Some(e) = effort {
                params.set("reasoning", obj([("effort", mapped_effort(model, e))]));
            } else if off_allowed {
                params.set("reasoning", obj([("effort", thinking_string(model, "off").map_or_else(|| s("none"), s))]));
            }
        }
        ("ant-ling", Some(e)) => {
            if let Some(v) = thinking_string(model, e) {
                params.set("reasoning", obj([("effort", s(v))]));
            }
        }
        ("together", _) => {
            params.set("reasoning", obj([("enabled", Value::Bool(effort.is_some()))]));
            if let Some(e) = effort.filter(|_| c.supports_reasoning_effort) {
                params.set("reasoning_effort", mapped_effort(model, e));
            }
        }
        ("string-thinking", _) => {
            if let Some(e) = effort {
                params.set("thinking", mapped_effort(model, e));
            } else if off_allowed {
                params.set("thinking", thinking_string(model, "off").map_or_else(|| s("none"), s));
            }
        }
        (_, Some(e)) if c.supports_reasoning_effort => params.set("reasoning_effort", mapped_effort(model, e)),
        (_, None) if c.supports_reasoning_effort => {
            if let Some(v) = thinking_string(model, "off") {
                params.set("reasoning_effort", s(v));
            }
        }
        _ => {}
    }
}

fn build_params(model: &Value, ctx: &Context, opts: &OpenAiOptions, c: &Compat) -> Value {
    let messages = convert_messages(model, ctx, c);
    let retention = resolve_cache_retention(opts);
    let key_mode = compat_value(model, "promptCacheKeyMode").and_then(Value::as_str).unwrap_or("auto");
    let supports_key = key_mode == "enabled" || (key_mode == "auto" && (str_at(model, "baseUrl").is_some_and(|b| b.contains("api.openai.com")) || (retention == "long" && c.supports_long_cache_retention)));
    let mut params = obj([("model", model.get("id").cloned().unwrap_or(Value::Null)), ("messages", Value::Array(messages)), ("stream", Value::Bool(true))]);
    if retention != "none" && supports_key && let Some(session) = opts.session_id.as_deref() {
        params.set("prompt_cache_key", s(clamp_prompt_cache_key(session)));
    }
    if retention == "long" && c.supports_long_cache_retention {
        params.set("prompt_cache_retention", s("24h"));
    }
    if c.supports_usage_in_streaming {
        params.set("stream_options", obj([("include_usage", Value::Bool(true))]));
    }
    if c.supports_store {
        params.set("store", Value::Bool(false));
    }
    if let Some(max) = opts.max_tokens.filter(|m| *m != 0.0 && !m.is_nan()) {
        params.set(if c.max_tokens_field == "max_tokens" { "max_tokens" } else { "max_completion_tokens" }, num(max));
    }
    if let Some(t) = opts.temperature {
        params.set("temperature", num(t));
    }
    if !ctx.tools.is_empty() {
        params.set("tools", Value::Array(convert_tools(&super::responses::request_tools(ctx), c)));
    } else if c.requires_tools_with_tool_history && has_tool_history(ctx) {
        params.set("tools", Value::Array(Vec::new()));
    }
    if let Some(choice) = &opts.tool_choice.as_ref().filter(|t| t.truthy()) {
        params.set("tool_choice", (*choice).clone());
    }
    apply_thinking(&mut params, model, opts, c);
    assign_sampling(&mut params, merge_sampling(model, opts.reasoning_effort.as_deref().unwrap_or("off"), opts.sampling_params.as_ref()));
    params
}

fn request_headers(model: &Value, opts: &OpenAiOptions, api_key: &str, c: &Compat) -> Vec<(String, String)> {
    let mut ours = base_headers(model);
    if resolve_cache_retention(opts) != "none"
        && c.send_session_affinity_headers
        && let Some(session) = opts.session_id.as_deref().filter(|s| !s.is_empty())
    {
        if c.session_affinity_format == "openrouter" {
            put_header(&mut ours, "x-session-id", Some(session));
        } else {
            if c.session_affinity_format == "openai" {
                put_header(&mut ours, "session_id", Some(session));
            }
            put_header(&mut ours, "x-client-request-id", Some(session));
            put_header(&mut ours, "x-session-affinity", Some(session));
        }
    }
    sdk_headers(api_key, ours.into_iter().map(|(k, v)| (k, Some(v))).chain(opts.headers.iter().cloned()).collect())
}

async fn run(http: &reqwest::Client, model: &Value, ctx: &Context, opts: &OpenAiOptions, out: &mut Out, state: &mut Completions) -> Result<(), Failure> {
    let api_key = client_api_key(model, opts).map_err(Failure::plain)?;
    let c = compat(model);
    if let Some(message) = guard(model, ctx, &c) {
        return Err(Failure::plain(message));
    }
    let params = build_params(model, ctx, opts, &c);
    let url = join_url(&opts.base_url(model), "/chat/completions");
    let headers = request_headers(model, opts, &api_key, &c);
    let response = http::post(http, &url, &headers, &params.to_js_string(), opts).await?;
    out.emit(Event::Start);
    state.supports_finish_reason = c.supports_finish_reason;
    let result = http::read_messages(response, opts, |chunk| state.process(out, &chunk)).await;
    state.apply_details(out);
    result?;
    state.finish(out, http::is_cancelled(opts))
}

pub async fn stream(http: &reqwest::Client, model: &Value, ctx: &Context, opts: &OpenAiOptions, tx: UnboundedSender<Event>) -> Value {
    let mut out = Out::new(model, tx);
    let mut state = Completions::new(model);
    let result = run(http, model, ctx, opts, &mut out, &mut state).await;
    state.apply_details(&mut out);
    finish_event(out, opts, result, None, true, std::convert::identity)
}
