use std::time::Duration;

use futures_util::StreamExt;
use tokio::sync::mpsc::UnboundedSender;

use super::http::{self, ABORTED, Failure, header_map};
use super::responses::{UNPORTED_COMPAT, convert_messages, convert_tools, request_tools};
use super::responses_stream::Responses;
use super::{Context, OpenAiOptions, Out, clamp_prompt_cache_key, compat_bool, finish_event, put_header, thinking_level, tools_fail_closed, unported_compat};
use crate::providers::anthropic::Event;
use crate::providers::v8json::v8_json_error;
use crate::providers::{js_trim, num, obj, s, str_at};
use crate::session::Value;

const DEFAULT_BASE_URL: &str = "https://chatgpt.com/backend-api";
const JWT_CLAIM_PATH: &str = "https://api.openai.com/auth";
const BASE_DELAY_MS: f64 = 1000.0;
const DEFAULT_MAX_RETRY_DELAY_MS: f64 = 60_000.0;
const STATUSES: [&str; 6] = ["completed", "incomplete", "failed", "cancelled", "queued", "in_progress"];

fn base64_value(c: u8) -> Option<u32> {
    match c {
        b'A'..=b'Z' => Some(u32::from(c - b'A')),
        b'a'..=b'z' => Some(u32::from(c - b'a') + 26),
        b'0'..=b'9' => Some(u32::from(c - b'0') + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn atob(text: &str) -> Option<Vec<u8>> {
    let trimmed = text.trim_end_matches('=');
    if trimmed.len() % 4 == 1 {
        return None;
    }
    let (mut out, mut bits, mut acc) = (Vec::new(), 0u32, 0u32);
    for c in trimmed.bytes() {
        acc = acc << 6 | base64_value(c)?;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

fn extract_account_id(token: &str) -> Result<String, Failure> {
    let id = (|| {
        let parts: Vec<&str> = token.split('.').collect();
        if parts.len() != 3 {
            return None;
        }
        let payload = Value::parse(&String::from_utf8_lossy(&atob(parts[1])?)).ok()?;
        payload.get(JWT_CLAIM_PATH)?.get("chatgpt_account_id").filter(|v| v.truthy()).and_then(Value::as_str).map(str::to_owned)
    })();
    id.ok_or_else(|| Failure::plain("Failed to extract accountId from token"))
}

pub(super) fn resolve_url(base: &str) -> String {
    let raw = if js_trim(base).is_empty() { DEFAULT_BASE_URL } else { base };
    let normalized = raw.trim_end_matches('/');
    if normalized.ends_with("/codex/responses") {
        normalized.to_owned()
    } else if normalized.ends_with("/codex") {
        format!("{normalized}/responses")
    } else {
        format!("{normalized}/codex/responses")
    }
}

fn build_body(model: &Value, ctx: &Context, opts: &OpenAiOptions, session: Option<&str>) -> Result<Value, Failure> {
    let supports_strict = compat_bool(model, "supportsStrictMode", true);
    let input = convert_messages(model, ctx, false).map_err(Failure::plain)?;
    let instructions = ctx.system_prompt.clone().filter(|p| !p.is_empty()).unwrap_or_else(|| "You are a helpful assistant.".to_owned());
    let mut body = obj([
        ("model", model.get("id").cloned().unwrap_or(Value::Null)),
        ("store", Value::Bool(false)),
        ("stream", Value::Bool(true)),
        ("instructions", s(instructions)),
        ("input", Value::Array(input)),
        ("text", obj([("verbosity", s(opts.text_verbosity.clone().filter(|v| !v.is_empty()).unwrap_or_else(|| "low".to_owned())))])),
        ("include", Value::Array(vec![s("reasoning.encrypted_content")])),
    ]);
    if let Some(session) = session {
        body.set("prompt_cache_key", s(session));
    }
    body.set("tool_choice", opts.tool_choice.clone().unwrap_or_else(|| s("auto")));
    body.set("parallel_tool_calls", Value::Bool(true));
    if let Some(t) = opts.temperature {
        body.set("temperature", num(t));
    }
    if let Some(tier) = &opts.service_tier {
        body.set("service_tier", s(tier.as_str()));
    }
    let tools = request_tools(ctx);
    if !tools.is_empty() {
        body.set("tools", Value::Array(convert_tools(&tools, &Value::Null, supports_strict)));
    }
    if let Some(requested) = opts.reasoning_effort.as_deref() {
        let effort = if requested == "none" {
            match thinking_level(model, "off") {
                None => s("none"),
                Some(v) => v,
            }
        } else {
            match thinking_level(model, requested) {
                None | Some(Value::Null) => s(requested),
                Some(v) => v,
            }
        };
        if effort != Value::Null {
            body.set("reasoning", obj([("effort", effort), ("summary", s(opts.reasoning_summary.clone().unwrap_or_else(|| "auto".to_owned())))]));
        }
    } else if model.get("reasoning").is_some_and(Value::truthy) && thinking_level(model, "off") != Some(Value::Null) {
        let off = match thinking_level(model, "off") {
            None => s("none"),
            Some(v) => v,
        };
        body.set("reasoning", obj([("effort", off)]));
    }
    Ok(body)
}

fn request_headers(model: &Value, opts: &OpenAiOptions, token: &str, account: &str, session: Option<&str>) -> Vec<(String, String)> {
    let mut headers = Vec::new();
    put_header(&mut headers, "originator", Some("pi"));
    put_header(&mut headers, "user-agent", Some(concat!("pi/1.5.2 (rust; pegasus-agent/", env!("CARGO_PKG_VERSION"), ")")));
    if let Some(Value::Object(fields)) = model.get("headers") {
        for (k, v) in fields {
            put_header(&mut headers, k, v.as_str());
        }
    }
    for (k, v) in &opts.headers {
        put_header(&mut headers, k, v.as_deref());
    }
    put_header(&mut headers, "authorization", Some(&format!("Bearer {token}")));
    put_header(&mut headers, "chatgpt-account-id", Some(account));
    put_header(&mut headers, "openai-beta", Some("responses=experimental"));
    put_header(&mut headers, "accept", Some("text/event-stream"));
    put_header(&mut headers, "content-type", Some("application/json"));
    if let Some(session) = session {
        put_header(&mut headers, "session-id", Some(session));
        put_header(&mut headers, "x-client-request-id", Some(session));
    }
    headers
}

fn gap_match(lower: &str, a: &str, b: &str) -> bool {
    lower.match_indices(a).any(|(at, _)| {
        let rest = &lower[at + a.len()..];
        rest.starts_with(b) || rest.chars().next().is_some_and(|c| c != '\n' && rest[c.len_utf8()..].starts_with(b))
    })
}

fn is_terminal_rate_limit(text: &str) -> bool {
    let lower = text.to_lowercase();
    ["gousagelimiterror", "freeusagelimiterror", "monthly usage limit reached", "available balance", "insufficient_quota", "out of budget", "quota exceeded", "billing"].iter().any(|n| lower.contains(n))
}

fn is_retryable(status: u16, text: &str) -> bool {
    if status == 429 && is_terminal_rate_limit(text) {
        return false;
    }
    if matches!(status, 429 | 500 | 502 | 503 | 504) {
        return true;
    }
    let lower = text.to_lowercase();
    gap_match(&lower, "rate", "limit") || lower.contains("overloaded") || gap_match(&lower, "service", "unavailable") || gap_match(&lower, "upstream", "connect") || gap_match(&lower, "connection", "refused")
}

fn retry_after_ms(headers: &reqwest::header::HeaderMap) -> Option<f64> {
    let get = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    let number = |text: &str| js_trim(text).parse::<f64>().ok().filter(|n| n.is_finite());
    if let Some(ms) = get("retry-after-ms")
        && let Some(n) = if js_trim(ms).is_empty() { Some(0.0) } else { number(ms) }
    {
        return Some(n.max(0.0));
    }
    let after = get("retry-after").filter(|v| !v.is_empty())?;
    if let Some(seconds) = number(after) {
        return Some((seconds * 1000.0).max(0.0));
    }
    let date = httpdate::parse_http_date(after).ok()?;
    let target = date.duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
    Some((target - crate::providers::now_ms()).max(0.0))
}

fn friendly_error(status: u16, status_text: &str, raw: &str) -> String {
    let mut message = if !raw.is_empty() { raw.to_owned() } else if !status_text.is_empty() { status_text.to_owned() } else { "Request failed".to_owned() };
    let mut friendly = None;
    if let Ok(parsed) = Value::parse(raw)
        && let Some(err) = parsed.get("error").filter(|e| e.truthy())
    {
        let code = ["code", "type"].iter().find_map(|k| err.get(k).filter(|v| v.truthy())).map(|v| super::js_text(Some(v))).unwrap_or_default().to_lowercase();
        if ["usage_limit_reached", "usage_not_included", "rate_limit_exceeded"].iter().any(|c| code.contains(c)) || status == 429 {
            let plan = err.get("plan_type").filter(|p| p.truthy()).map(|p| format!(" ({} plan)", super::js_text(Some(p)).to_lowercase())).unwrap_or_default();
            let when = err
                .get("resets_at")
                .and_then(Value::as_f64)
                .filter(|r| *r != 0.0)
                .map(|r| format!(" Try again in ~{} min.", (((r * 1000.0 - crate::providers::now_ms()) / 60_000.0 + 0.5).floor()).max(0.0)))
                .unwrap_or_default();
            friendly = Some(js_trim(&format!("You have hit your ChatGPT usage limit{plan}.{when}")).to_owned());
        }
        if let Some(m) = err.get("message").filter(|m| m.truthy()) {
            message = super::js_text(Some(m));
        } else if let Some(f) = &friendly {
            message = f.clone();
        }
    }
    friendly.unwrap_or(message)
}

enum Step {
    Done(reqwest::Response),
    Retry,
    Fail(Failure, bool),
}

async fn attempt(http: &reqwest::Client, url: &str, headers: &[(String, String)], body: &str, opts: &OpenAiOptions, attempt: u32) -> Step {
    let send = http.post(url).headers(header_map(headers)).body(body.to_owned()).send();
    let sent = match opts.timeout_ms.filter(|t| *t > 0) {
        Some(ms) => match tokio::time::timeout(Duration::from_millis(ms), send).await {
            Ok(r) => r,
            Err(_) => return Step::Fail(Failure::plain(format!("Codex SSE response headers timed out after {ms}ms")), false),
        },
        None => send.await,
    };
    let response = match sent {
        Ok(r) => r,
        Err(e) => return Step::Fail(http::connection_failure(&e), false),
    };
    if response.status().is_success() {
        return Step::Done(response);
    }
    let status = response.status();
    let response_headers = response.headers().clone();
    let text = response.text().await.unwrap_or_default();
    if attempt < opts.max_retries && is_retryable(status.as_u16(), &text) {
        let delay = retry_after_ms(&response_headers).unwrap_or(BASE_DELAY_MS * 2f64.powi(attempt as i32));
        let max = opts.max_retry_delay_ms.unwrap_or(DEFAULT_MAX_RETRY_DELAY_MS);
        if max > 0.0 && delay > max && retry_after_ms(&response_headers).is_some() {
            let message = format!("Server requested {}s retry delay (max: {}s)", (delay / 1000.0).ceil(), (max / 1000.0).ceil());
            return Step::Fail(Failure::plain(message), true);
        }
        if !http::sleep_or_cancel(delay, opts).await {
            return Step::Fail(Failure::plain(ABORTED), false);
        }
        return Step::Retry;
    }
    Step::Fail(Failure::plain(friendly_error(status.as_u16(), status.canonical_reason().unwrap_or(""), &text)), false)
}

async fn post(http: &reqwest::Client, url: &str, headers: &[(String, String)], body: &str, opts: &OpenAiOptions) -> Result<reqwest::Response, Failure> {
    let mut n = 0u32;
    loop {
        if http::is_cancelled(opts) {
            return Err(Failure::plain(ABORTED));
        }
        match attempt(http, url, headers, body, opts, n).await {
            Step::Done(response) => return Ok(response),
            Step::Retry => n += 1,
            Step::Fail(failure, delay_exceeded) => {
                if http::is_cancelled(opts) || failure.message == ABORTED {
                    return Err(Failure::plain(ABORTED));
                }
                if n < opts.max_retries && !delay_exceeded && !failure.message.contains("usage limit") {
                    if !http::sleep_or_cancel(BASE_DELAY_MS * 2f64.powi(n as i32), opts).await {
                        return Err(Failure::plain(ABORTED));
                    }
                    n += 1;
                    continue;
                }
                return Err(failure);
            }
        }
    }
}

fn parse_chunk(chunk: &[u8]) -> Result<Option<Value>, Failure> {
    let text = String::from_utf8_lossy(chunk);
    let data: Vec<&str> = text.split('\n').filter(|l| l.starts_with("data:")).map(|l| js_trim(&l[5..])).collect();
    if data.is_empty() {
        return Ok(None);
    }
    let joined = js_trim(&data.join("\n")).to_owned();
    if joined.is_empty() || joined == "[DONE]" {
        return Ok(None);
    }
    match Value::parse(&joined) {
        Ok(v) => Ok(Some(v)),
        Err(_) => Err(Failure::plain(format!("Invalid Codex SSE JSON: {}", v8_json_error(&joined).unwrap_or_else(|| "Unexpected token in JSON".to_owned())))),
    }
}

fn find_double_lf(buffer: &[u8]) -> Option<usize> {
    buffer.windows(2).position(|w| w == b"\n\n")
}

fn event_error(event: &Value) -> (Option<String>, Option<String>) {
    let nested = event.get("error").filter(|e| matches!(e, Value::Object(_)));
    let pick = |key: &str| {
        event
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| nested.and_then(|n| n.get(key)).and_then(Value::as_str).map(str::to_owned))
    };
    (pick("code"), pick("message"))
}

fn map_event(event: &Value, out: &mut Out) -> Result<Option<(Value, bool)>, Failure> {
    let Some(kind) = str_at(event, "type").filter(|t| !t.is_empty()) else { return Ok(None) };
    match kind {
        "error" => {
            let (code, message) = event_error(event);
            let shown = message.filter(|m| !m.is_empty()).or(code.filter(|c| !c.is_empty())).unwrap_or_else(|| event.to_js_string());
            Err(Failure::plain(format!("Codex error: {shown}")))
        }
        "response.failed" => {
            let message = event.get("response").and_then(|r| r.get("error")).and_then(|e| e.get("message")).and_then(Value::as_str).filter(|m| !m.is_empty());
            Err(Failure::plain(message.unwrap_or("Codex response failed")))
        }
        "response.done" | "response.completed" | "response.incomplete" => {
            let mut mapped = event.clone();
            mapped.set("type", s("response.completed"));
            if let Some(response) = event.get("response").filter(|r| r.truthy()) {
                if let Some(end_turn) = response.get("end_turn").and_then(Value::as_bool) {
                    out.output.set("endTurn", Value::Bool(end_turn));
                }
                let status = response.get("status").and_then(Value::as_str).filter(|st| STATUSES.contains(st));
                let mut normalized = response.clone();
                match status {
                    Some(st) => normalized.set("status", s(st)),
                    None => normalized.remove("status"),
                }
                mapped.set("response", normalized);
            }
            Ok(Some((mapped, true)))
        }
        _ => Ok(Some((event.clone(), false))),
    }
}

async fn read_events(response: reqwest::Response, opts: &OpenAiOptions, out: &mut Out, state: &mut Responses) -> Result<(), Failure> {
    let mut body = response.bytes_stream();
    let mut buffer: Vec<u8> = Vec::new();
    loop {
        let chunk = match &opts.cancel {
            Some(c) => tokio::select! { next = body.next() => next, () = c.cancelled() => return Err(Failure::plain(ABORTED)) },
            None => body.next().await,
        };
        let ended = match chunk {
            Some(Ok(bytes)) => {
                buffer.extend_from_slice(&bytes);
                false
            }
            Some(Err(e)) => return Err(Failure::plain(e.to_string())),
            None => {
                if !String::from_utf8_lossy(&buffer).trim().is_empty() {
                    buffer.extend_from_slice(b"\n\n");
                }
                true
            }
        };
        while let Some(at) = find_double_lf(&buffer) {
            let frame: Vec<u8> = buffer.drain(..at + 2).take(at).collect();
            let Some(event) = parse_chunk(&frame)? else { continue };
            if let Some((mapped, last)) = map_event(&event, out)? {
                state.process(out, &mapped)?;
                if last {
                    return Ok(());
                }
            }
        }
        if ended {
            return Ok(());
        }
    }
}

async fn run(http: &reqwest::Client, model: &Value, ctx: &Context, opts: &OpenAiOptions, out: &mut Out) -> Result<(), Failure> {
    let token = opts.api_key.clone().filter(|k| !k.is_empty()).ok_or_else(|| Failure::plain(format!("No API key for provider: {}", str_at(model, "provider").unwrap_or("undefined"))))?;
    let account = extract_account_id(&token)?;
    if let Some(message) = tools_fail_closed(ctx).or_else(|| unported_compat(model, &UNPORTED_COMPAT)) {
        return Err(Failure::plain(message));
    }
    let session = if opts.cache_retention.as_deref() == Some("none") { None } else { opts.session_id.as_deref().map(clamp_prompt_cache_key) };
    let body = build_body(model, ctx, opts, session.as_deref())?;
    let headers = request_headers(model, opts, &token, &account, session.as_deref());
    let url = resolve_url(&opts.base_url(model));
    let response = post(http, &url, &headers, &body.to_js_string(), opts).await?;
    out.emit(Event::Start);
    let mut state = Responses::new(model, opts.service_tier.clone(), true);
    read_events(response, opts, out, &mut state).await?;
    state.finish(out)?;
    if http::is_cancelled(opts) {
        return Err(Failure::plain(ABORTED));
    }
    match out.stop_reason() {
        "pending" => Err(Failure::plain("Codex stream ended without a stop reason")),
        "aborted" | "error" => Err(Failure::plain(str_at(&out.output, "errorMessage").filter(|m| !m.is_empty()).unwrap_or("An unknown error occurred").to_owned())),
        _ => Ok(()),
    }
}

pub async fn stream(http: &reqwest::Client, model: &Value, ctx: &Context, opts: &OpenAiOptions, tx: UnboundedSender<Event>) -> Value {
    let mut out = Out::new(model, tx);
    out.output.set("api", s("openai-codex-responses"));
    let result = run(http, model, ctx, opts, &mut out).await;
    finish_event(out, opts, result, None, false, std::convert::identity)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_id_comes_from_the_jwt_claim() {
        let payload = r#"{"https://api.openai.com/auth":{"chatgpt_account_id":"acct_1"}}"#;
        let encoded = "eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYWNjdF8xIn19";
        assert_eq!(String::from_utf8(atob(encoded).unwrap()).unwrap(), payload);
        assert_eq!(extract_account_id(&format!("a.{encoded}.c")).unwrap(), "acct_1");
        assert_eq!(extract_account_id("nope").unwrap_err().message, "Failed to extract accountId from token");
    }

    #[test]
    fn urls_and_retry_rules() {
        assert_eq!(resolve_url(""), "https://chatgpt.com/backend-api/codex/responses");
        assert_eq!(resolve_url("https://x.test/codex/"), "https://x.test/codex/responses");
        assert_eq!(resolve_url("https://x.test/codex/responses"), "https://x.test/codex/responses");
        assert!(!is_retryable(429, "insufficient_quota"));
        assert!(is_retryable(503, ""));
        assert!(!is_retryable(400, "Service  unavailable") && is_retryable(400, "service-unavailable"));
        assert!(is_retryable(400, "Rate limit hit") && is_retryable(400, "overloaded"));
    }

    #[test]
    fn usage_limit_message_is_friendly() {
        let body = r#"{"error":{"code":"usage_limit_reached","message":"limit","plan_type":"PLUS","resets_at":1}}"#;
        assert_eq!(friendly_error(429, "", body), "You have hit your ChatGPT usage limit (plus plan). Try again in ~0 min.");
        assert_eq!(friendly_error(500, "", "boom"), "boom");
        assert_eq!(friendly_error(502, "Bad Gateway", ""), "Bad Gateway");
    }

    #[test]
    fn sse_frames_split_on_double_lf_only() {
        assert!(parse_chunk(b"event: x\ndata: {\"a\":1}\ndata: ").unwrap().is_some());
        let frame = parse_chunk(b"data: {not json").unwrap_err();
        assert!(frame.message.starts_with("Invalid Codex SSE JSON:"));
        assert!(parse_chunk(b": c").unwrap().is_none() && parse_chunk(b"data: [DONE]").unwrap().is_none());
    }
}
