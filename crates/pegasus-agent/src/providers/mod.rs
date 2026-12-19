//! LLM provider clients. Each mirrors the pi-ai 1.5.2 client it replaces, request body for request body.

pub mod anthropic;
pub mod auth;
mod jsonrepair;
pub mod retry;
pub mod sse;
mod transform;
mod v8json;

use crate::session::Value;

pub(crate) fn obj<const N: usize>(pairs: [(&str, Value); N]) -> Value {
    Value::Object(pairs.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

pub(crate) fn s(text: impl Into<String>) -> Value {
    Value::String(text.into())
}

pub(crate) fn num(n: f64) -> Value {
    Value::Number(n)
}

/// `String.prototype.trim`: JS whitespace is Unicode White_Space minus U+0085, plus U+FEFF.
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

pub(crate) fn str_at<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

pub fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |d| d.as_millis() as f64)
}
