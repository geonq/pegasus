use std::time::Duration;

use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};

use super::OpenAiOptions;
use super::sse::SdkSse;
use crate::providers::{js_trim, or_cancelled};
use crate::providers::retry::{ApiError, is_retryable, retry_delay_ms};
use crate::session::Value;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(600);
const MAX_BODY_UNITS: usize = 4000;
pub(super) const ABORTED: &str = "Request was aborted";

#[derive(Debug, Clone)]
pub(crate) struct Failure {
    pub status: Option<u16>,
    pub headers: Box<HeaderMap>,
    pub message: String,
    pub error: Option<Value>,
}

impl Failure {
    pub fn plain(message: impl Into<String>) -> Failure {
        Failure { status: None, headers: Box::default(), message: message.into(), error: None }
    }

    pub fn api(status: Option<u16>, headers: HeaderMap, error: Option<Value>, text: Option<&str>) -> Failure {
        let message = make_message(status, error.as_ref(), text);
        Failure { status, headers: Box::new(headers), message, error }
    }

    fn body(&self) -> Option<String> {
        let error = self.error.as_ref()?;
        if !matches!(error, Value::Object(fields) if !fields.is_empty()) {
            return None;
        }
        let text = js_trim(&error.to_js_string()).to_owned();
        if text.is_empty() {
            return None;
        }
        let units: Vec<u16> = text.encode_utf16().collect();
        if units.len() <= MAX_BODY_UNITS {
            return Some(text);
        }
        Some(format!("{}... [truncated {} chars]", String::from_utf16_lossy(&units[..MAX_BODY_UNITS]), units.len() - MAX_BODY_UNITS))
    }
}

fn make_message(status: Option<u16>, error: Option<&Value>, text: Option<&str>) -> String {
    let from_error = error.and_then(|e| match e.get("message") {
        Some(m) if m.truthy() => Some(match m {
            Value::String(t) => t.clone(),
            other => other.to_js_string(),
        }),
        _ => e.truthy().then(|| e.to_js_string()),
    });
    let msg = from_error.or_else(|| text.map(str::to_owned)).filter(|m| !m.is_empty());
    match (status, msg) {
        (Some(st), Some(m)) => format!("{st} {m}"),
        (Some(st), None) => format!("{st} status code (no body)"),
        (None, Some(m)) => m,
        (None, None) => "(no status code or body)".to_owned(),
    }
}

pub(super) fn format_error(failure: &Failure, prefix: Option<&str>) -> String {
    let body = failure.body();
    let carries = body.as_ref().is_none_or(|b| failure.message.contains(b.as_str()));
    match (failure.status, body, prefix) {
        (Some(status), Some(body), prefix) if !carries => match prefix {
            Some(p) => format!("{p} ({status}): {body}"),
            None => format!("{status}: {body}"),
        },
        (Some(status), _, Some(p)) => format!("{p} ({status}): {}", failure.message),
        _ => failure.message.clone(),
    }
}

pub(super) fn inner_error(json: &Value) -> Option<Value> {
    match json {
        Value::Object(_) | Value::Array(_) => match json.get("error") {
            Some(e) if *e != Value::Null => Some(e.clone()),
            _ => Some(json.clone()),
        },
        _ => None,
    }
}

pub(super) fn header_map(headers: &[(String, String)]) -> HeaderMap {
    let mut map = HeaderMap::new();
    for (k, v) in headers {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            map.insert(name, value);
        }
    }
    map
}

pub(super) fn connection_failure(e: &reqwest::Error) -> Failure {
    let detail = if e.is_timeout() { "Request timed out." } else { "Connection error." };
    let cause = std::error::Error::source(e).map(|c| c.to_string()).filter(|c| !c.is_empty());
    Failure::plain(cause.map_or_else(|| detail.to_owned(), |c| format!("{detail}: {c}")))
}

pub(super) fn is_cancelled(opts: &OpenAiOptions) -> bool {
    opts.cancel.as_ref().is_some_and(|c| c.is_cancelled())
}

pub(super) async fn sleep_or_cancel(ms: f64, opts: &OpenAiOptions) -> bool {
    let sleep = tokio::time::sleep(Duration::from_millis(ms.max(0.0) as u64));
    match &opts.cancel {
        Some(c) => tokio::select! { () = sleep => true, () = c.cancelled() => false },
        None => {
            sleep.await;
            true
        }
    }
}

async fn send_once(http: &reqwest::Client, url: &str, headers: &[(String, String)], body: &str, opts: &OpenAiOptions) -> Result<reqwest::Response, Failure> {
    let timeout = opts.timeout_ms.map_or(DEFAULT_TIMEOUT, Duration::from_millis);
    let send = http.post(url).headers(header_map(headers)).body(body.to_owned()).send();
    let response = match tokio::time::timeout(timeout, send).await {
        Err(_) => return Err(Failure::plain("Request timed out.")),
        Ok(Err(e)) => return Err(connection_failure(&e)),
        Ok(Ok(r)) => r,
    };
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let headers = response.headers().clone();
    let text = response.text().await.unwrap_or_default();
    let json = Value::parse(&text).ok().filter(Value::truthy);
    let (error, message) = match &json {
        Some(json) => (inner_error(json), None),
        None => (None, Some(text.as_str())),
    };
    Err(Failure::api(Some(status.as_u16()), headers, error, message))
}

pub(super) async fn post(http: &reqwest::Client, url: &str, headers: &[(String, String)], body: &str, opts: &OpenAiOptions) -> Result<reqwest::Response, Failure> {
    let mut remaining = opts.max_retries;
    loop {
        if is_cancelled(opts) {
            return Err(Failure::plain(ABORTED));
        }
        let failure = match or_cancelled(opts.cancel.as_ref(), send_once(http, url, headers, body, opts)).await {
            None => return Err(Failure::plain(ABORTED)),
            Some(Ok(response)) => return Ok(response),
            Some(Err(failure)) => failure,
        };
        if is_cancelled(opts) {
            return Err(Failure::plain(ABORTED));
        }
        let api = ApiError { status: failure.status, headers: (*failure.headers).clone(), message: failure.message.clone() };
        if remaining == 0 || !is_retryable(&api) {
            return Err(failure);
        }
        let retry_index = opts.max_retries - remaining;
        remaining -= 1;
        match retry_delay_ms(&api, retry_index, opts.max_retry_delay_ms) {
            Ok(ms) => {
                if !sleep_or_cancel(ms, opts).await {
                    return Err(Failure::plain(ABORTED));
                }
            }
            Err(message) => return Err(Failure::plain(message)),
        }
    }
}

pub(super) async fn read_messages(response: reqwest::Response, opts: &OpenAiOptions, mut on_data: impl FnMut(Value) -> Result<(), Failure>) -> Result<(), Failure> {
    let headers = response.headers().clone();
    let mut body = response.bytes_stream();
    let mut decoder = SdkSse::default();
    loop {
        let chunk = match &opts.cancel {
            Some(c) => tokio::select! { next = body.next() => next, () = c.cancelled() => return Err(Failure::plain(ABORTED)) },
            None => body.next().await,
        };
        let (messages, ended) = match chunk {
            Some(Ok(bytes)) => (decoder.push(&bytes), false),
            Some(Err(e)) => return Err(Failure::plain(e.to_string())),
            None => (decoder.finish(), true),
        };
        for message in messages {
            if message.data == "[DONE]" {
                return Ok(());
            }
            let Ok(data) = Value::parse(&message.data) else {
                return Err(Failure::plain("Error reading response: malformed server-sent event JSON."));
            };
            if message.event.as_deref() == Some("error") {
                let inner = data.get("error").filter(|e| **e != Value::Null).cloned().unwrap_or(data);
                return Err(Failure::api(None, headers, Some(inner), None));
            }
            if let Some(error) = data.get("error").filter(|e| e.truthy()) {
                return Err(Failure::api(None, headers, Some(error.clone()), None));
            }
            on_data(data)?;
        }
        if ended {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn failure(status: u16, json: &str) -> Failure {
        let parsed = Value::parse(json).unwrap();
        Failure::api(Some(status), HeaderMap::new(), inner_error(&parsed), None)
    }

    #[test]
    fn sdk_error_messages_follow_the_openai_sdk() {
        assert_eq!(failure(429, r#"{"error":{"message":"slow","code":"x"}}"#).message, "429 slow");
        assert_eq!(failure(502, r#"{"oops":1}"#).message, "502 {\"oops\":1}");
        assert_eq!(Failure::api(Some(400), HeaderMap::new(), None, Some("bad")).message, "400 bad");
        assert_eq!(Failure::api(Some(500), HeaderMap::new(), None, None).message, "500 status code (no body)");
        assert_eq!(Failure::api(None, HeaderMap::new(), Some(Value::Null), None).message, "(no status code or body)");
    }

    #[test]
    fn provider_error_prefix_and_body_rules() {
        let f = failure(429, r#"{"error":{"message":"slow","code":"x"}}"#);
        assert_eq!(format_error(&f, Some("OpenAI API error")), "OpenAI API error (429): {\"message\":\"slow\",\"code\":\"x\"}");
        assert_eq!(format_error(&f, None), "429: {\"message\":\"slow\",\"code\":\"x\"}");
        let plain = Failure::api(Some(400), HeaderMap::new(), None, Some("bad"));
        assert_eq!(format_error(&plain, Some("OpenAI API error")), "OpenAI API error (400): 400 bad");
        assert_eq!(format_error(&Failure::plain("boom"), Some("OpenAI API error")), "boom");
    }

    #[test]
    fn long_bodies_are_truncated_in_utf16_units() {
        let long = "a".repeat(4010);
        let f = Failure::api(Some(400), HeaderMap::new(), Some(Value::parse(&format!(r#"{{"k":"{long}"}}"#)).unwrap()), None);
        assert!(f.body().unwrap().ends_with("... [truncated 10 chars]") || f.body().unwrap().contains("... [truncated"));
    }
}
