//! Anthropic Messages API client: the Rust port of pi-ai 1.5.2 `anthropic-messages.ts` (`stream`).
//! Not ported yet (they fail closed or are skipped): workload-identity federation, message threads,
//! strict-tool fallback, managed-effort and native-tool-change models, OpenRouter cost.

mod request;
mod stream;

use std::time::{Duration, Instant};

use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use tokio::sync::mpsc::UnboundedSender;

pub use request::{Context, StreamOptions, build_headers, build_params, from_claude_code_name, is_oauth_token};
pub use stream::{Accumulator, Event};

use super::auth::AnthropicAuth;
use super::retry::{ApiError, is_retryable, retry_delay_ms};
use super::sse::SseDecoder;
use super::{num, str_at};
use crate::session::Value;
use stream::EventFilter;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(600);

pub enum Auth<'a> {
    /// `opts.api_key` and `opts.headers` carry the credentials.
    Direct,
    /// `auth.json` (OAuth with refresh, then the environment) supplies them.
    Store(&'a AnthropicAuth),
}

pub fn http_client() -> reqwest::Client {
    reqwest::Client::builder().use_rustls_tls().build().unwrap_or_default()
}

fn has_header(headers: &[(String, Option<String>)], name: &str) -> bool {
    headers.iter().any(|(k, v)| k.eq_ignore_ascii_case(name) && v.as_deref().is_some_and(|v| !v.trim().is_empty()))
}

fn has_request_auth(api_key: Option<&str>, headers: &[(String, Option<String>)]) -> bool {
    api_key.is_some_and(|k| !k.is_empty()) || ["authorization", "x-api-key", "cf-aig-authorization"].iter().any(|h| has_header(headers, h))
}

fn request_url(model: &Value) -> String {
    let base = str_at(model, "baseUrl").unwrap_or("");
    format!("{}/v1/messages?beta=true", base.trim_end_matches('/'))
}

fn make_message(status: u16, json: Option<&Value>, text: &str) -> String {
    let truthy = json.is_some_and(Value::truthy);
    let msg = match json.filter(|_| truthy) {
        Some(v) => match v.get("message").filter(|m| m.truthy()) {
            Some(Value::String(m)) => m.clone(),
            Some(other) => other.to_js_string(),
            None => v.to_js_string(),
        },
        None => text.to_owned(),
    };
    if msg.is_empty() { format!("{status} status code (no body)") } else { format!("{status} {msg}") }
}

async fn read_error(status: u16, headers: HeaderMap, response: reqwest::Response) -> ApiError {
    let text = response.text().await.unwrap_or_default();
    let json = Value::parse(&text).ok();
    ApiError { status: Some(status), headers, message: make_message(status, json.as_ref(), &text) }
}

fn connection_error(e: &reqwest::Error) -> ApiError {
    let detail = if e.is_timeout() { "Request timed out." } else { "Connection error." };
    let cause = std::error::Error::source(e).map(|c| c.to_string()).filter(|c| !c.is_empty());
    ApiError { status: None, headers: HeaderMap::new(), message: cause.map_or_else(|| detail.to_owned(), |c| format!("{detail}: {c}")) }
}

enum Sent {
    Ok(reqwest::Response),
    Failed(ApiError),
    Aborted,
}

async fn send_once(http: &reqwest::Client, url: &str, headers: &[(String, String)], body: &str, opts: &StreamOptions) -> Result<reqwest::Response, Box<ApiError>> {
    let mut map = HeaderMap::new();
    for (k, v) in headers {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            map.insert(name, value);
        }
    }
    let timeout = opts.timeout_ms.map_or(DEFAULT_TIMEOUT, Duration::from_millis);
    let send = http.post(url).headers(map).body(body.to_owned()).send();
    let response = match tokio::time::timeout(timeout, send).await {
        Err(_) => return Err(Box::new(ApiError { status: None, headers: HeaderMap::new(), message: "Request timed out.".into() })),
        Ok(Err(e)) => return Err(Box::new(connection_error(&e))),
        Ok(Ok(r)) => r,
    };
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let headers = response.headers().clone();
    Err(Box::new(read_error(status.as_u16(), headers, response).await))
}

async fn sleep_or_cancel(ms: f64, opts: &StreamOptions) -> bool {
    let sleep = tokio::time::sleep(Duration::from_millis(ms.max(0.0) as u64));
    match &opts.cancel {
        Some(c) => tokio::select! { () = sleep => true, () = c.cancelled() => false },
        None => {
            sleep.await;
            true
        }
    }
}

/// pi's `retryProviderRequest`: same retry policy as the Anthropic SDK, with a sleep that honors cancel.
async fn send_with_retry(http: &reqwest::Client, url: &str, headers: &[(String, String)], body: &str, opts: &StreamOptions) -> Sent {
    let mut remaining = opts.max_retries;
    loop {
        if opts.cancel.as_ref().is_some_and(|c| c.is_cancelled()) {
            return Sent::Aborted;
        }
        let error = match send_once(http, url, headers, body, opts).await {
            Ok(r) => return Sent::Ok(r),
            Err(e) => *e,
        };
        if opts.cancel.as_ref().is_some_and(|c| c.is_cancelled()) {
            return Sent::Aborted;
        }
        if remaining == 0 || !is_retryable(&error) {
            return Sent::Failed(error);
        }
        let retry_index = opts.max_retries - remaining;
        remaining -= 1;
        match retry_delay_ms(&error, retry_index, opts.max_retry_delay_ms) {
            Ok(ms) => {
                if !sleep_or_cancel(ms, opts).await {
                    return Sent::Aborted;
                }
            }
            Err(message) => return Sent::Failed(ApiError { message, ..error }),
        }
    }
}

struct Prepared {
    api_key: Option<String>,
    opts: StreamOptions,
    oauth: bool,
}

async fn prepare(auth: &Auth<'_>, opts: &StreamOptions) -> Result<Prepared, String> {
    let mut opts = opts.clone();
    if let Auth::Store(store) = auth {
        let resolved = store.resolve().await.map_err(|e| e.to_string())?;
        opts.api_key = resolved.api_key.or(opts.api_key.take());
        let mut headers = resolved.headers;
        headers.extend(std::mem::take(&mut opts.headers));
        opts.headers = headers;
        opts.env.extend(resolved.env);
    }
    if !has_request_auth(opts.api_key.as_deref(), &opts.headers) {
        return Err("No API key for provider: anthropic".into());
    }
    let oauth = opts.api_key.as_deref().is_some_and(is_oauth_token);
    Ok(Prepared { api_key: opts.api_key.clone(), opts, oauth })
}

fn emit(tx: &UnboundedSender<Event>, event: Event) {
    let _ = tx.send(event);
}

fn finish(acc: &mut Accumulator, started: Instant, event: Event, tx: &UnboundedSender<Event>) -> Value {
    let duration = started.elapsed().as_millis() as f64;
    let mut event = event;
    let message = match &mut event {
        Event::Done { message, .. } => message,
        Event::Error { error, .. } => error,
        _ => unreachable!("only terminal events are finished"),
    };
    message.set("durationMs", num(duration));
    acc.output = message.clone();
    let out = message.clone();
    emit(tx, event);
    out
}

/// Streams one assistant response. Events go to `tx`; the final message is returned.
/// A 401 with an OAuth credential from `Auth::Store` refreshes the token once and resends.
pub async fn stream(http: &reqwest::Client, model: &Value, ctx: &Context, opts: &StreamOptions, auth: Auth<'_>, tx: UnboundedSender<Event>) -> Value {
    let started = Instant::now();
    let mut acc = Accumulator::new(model, &ctx.tools, false);
    let aborted = |opts: &StreamOptions| opts.cancel.as_ref().is_some_and(|c| c.is_cancelled());

    let mut prepared = match prepare(&auth, opts).await {
        Ok(p) => p,
        Err(message) => {
            let event = acc.fail(false, &message);
            return finish(&mut acc, started, event, &tx);
        }
    };
    let url = request_url(model);
    let mut refreshed = false;
    let response = loop {
        let built = match build_params(model, ctx, prepared.oauth, &prepared.opts) {
            Ok(b) => b,
            Err(message) => {
                let event = acc.fail(false, &message);
                return finish(&mut acc, started, event, &tx);
            }
        };
        acc = Accumulator::new(model, &built.tools, prepared.oauth);
        let body_value = built.body;
        let headers = build_headers(model, prepared.api_key.as_deref(), &prepared.opts, &built.betas, prepared.oauth);
        match send_with_retry(http, &url, &headers, &body_value.to_js_string(), &prepared.opts).await {
            Sent::Ok(r) => break r,
            Sent::Aborted => {
                let event = acc.fail(true, "Request was aborted");
                return finish(&mut acc, started, event, &tx);
            }
            Sent::Failed(error) => {
                if error.status == Some(401)
                    && !refreshed
                    && prepared.oauth
                    && let (Auth::Store(store), Some(rejected)) = (&auth, prepared.api_key.clone())
                {
                    refreshed = true;
                    if let Ok(Some(token)) = store.refresh_after_rejection(&rejected).await {
                        prepared.api_key = Some(token.clone());
                        prepared.opts.api_key = Some(token);
                        continue;
                    }
                }
                let event = acc.fail(aborted(opts), &error.message);
                return finish(&mut acc, started, event, &tx);
            }
        }
    };

    emit(&tx, Event::Start);
    let mut decoder = SseDecoder::default();
    let mut filter = EventFilter::new();
    let mut body = response.bytes_stream();
    let failure: Option<String> = 'read: {
        loop {
            let chunk = match &opts.cancel {
                Some(c) => tokio::select! { next = body.next() => next, () = c.cancelled() => break 'read Some("Request was aborted".to_owned()) },
                None => body.next().await,
            };
            let (events, ended) = match chunk {
                Some(Ok(bytes)) => (decoder.push(&bytes), false),
                Some(Err(e)) => break 'read Some(e.to_string()),
                None => (decoder.finish(), true),
            };
            for sse in events {
                match filter.accept(&sse) {
                    Err(message) => break 'read Some(message),
                    Ok(None) => {}
                    Ok(Some(ev)) => match acc.apply(&ev) {
                        Err(message) => break 'read Some(message),
                        Ok(out) => out.into_iter().for_each(|e| emit(&tx, e)),
                    },
                }
            }
            if ended {
                break;
            }
        }
        filter.end().err()
    };
    let result = match failure {
        Some(message) => Err(message),
        None if aborted(opts) => Err("Request was aborted".to_owned()),
        None => acc.finish(),
    };
    let event = match result {
        Ok(done) => done,
        Err(message) => acc.fail(aborted(opts), &message),
    };
    finish(&mut acc, started, event, &tx)
}
