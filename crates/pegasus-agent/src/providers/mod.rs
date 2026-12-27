
pub mod anthropic;
pub mod auth;
pub mod openai;
mod jsonrepair;
pub mod retry;
pub mod sse;
mod transform;
mod v8json;

use tokio_util::sync::CancellationToken;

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

pub(crate) async fn or_cancelled<T>(cancel: Option<&CancellationToken>, work: impl Future<Output = T>) -> Option<T> {
    match cancel {
        Some(c) => tokio::select! { done = work => Some(done), () = c.cancelled() => None },
        None => Some(work.await),
    }
}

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

pub(crate) fn or_zero(v: Option<&Value>) -> f64 {
    v.and_then(Value::as_f64).filter(|n| *n != 0.0 && !n.is_nan()).unwrap_or(0.0)
}

pub(crate) fn calculate_cost(rates: &Value, usage: &mut Value) {
    calculate_cost_with(rates, usage, |rate, output| (rate / 1_000_000.0) * output);
}

pub(crate) fn calculate_cost_with(rates: &Value, usage: &mut Value, output_cost: impl Fn(f64, f64) -> f64) {
    let field = |u: &Value, k: &str| u.get(k).and_then(Value::as_f64).unwrap_or(0.0);
    let (input, output) = (field(usage, "input"), field(usage, "output"));
    let (cache_read, cache_write) = (field(usage, "cacheRead"), field(usage, "cacheWrite"));
    let input_tokens = input + cache_read + cache_write;
    let mut tier_rates = rates.clone();
    let mut matched = -1.0;
    if let Some(tiers) = rates.get("tiers").and_then(Value::as_array) {
        for tier in tiers {
            let above = tier.get("inputTokensAbove").and_then(Value::as_f64).unwrap_or(f64::NAN);
            if input_tokens > above && above > matched {
                tier_rates = tier.clone();
                matched = above;
            }
        }
    }
    let rate = |k: &str| tier_rates.get(k).and_then(Value::as_f64).unwrap_or(f64::NAN);
    let long_write = field(usage, "cacheWrite1h");
    let short_write = cache_write - long_write;
    let cost_input = (rate("input") / 1_000_000.0) * input;
    let cost_output = output_cost(rate("output"), output);
    let cost_cache_read = (rate("cacheRead") / 1_000_000.0) * cache_read;
    let cost_cache_write = (rate("cacheWrite") * short_write + rate("input") * 2.0 * long_write) / 1_000_000.0;
    let total = cost_input + cost_output + cost_cache_read + cost_cache_write;
    if let Some(cost) = usage.get_mut("cost") {
        for (k, v) in [("input", cost_input), ("output", cost_output), ("cacheRead", cost_cache_read), ("cacheWrite", cost_cache_write), ("total", total)] {
            cost.set(k, num(v));
        }
        cost.set("totalFromProvider", Value::Bool(false));
    }
}
