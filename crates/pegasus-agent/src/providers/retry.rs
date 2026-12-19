//! Port of pi-ai `utils/provider-retry.ts` (the pinned Anthropic SDK retry policy with an interruptible sleep).

use reqwest::header::HeaderMap;

pub const DEFAULT_MAX_RETRY_DELAY_MS: f64 = 60_000.0;

/// An HTTP or connection failure; `status` is `None` for connection errors.
#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: Option<u16>,
    pub headers: HeaderMap,
    pub message: String,
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

pub fn is_retryable(error: &ApiError) -> bool {
    match header(&error.headers, "x-should-retry") {
        Some("true") => return true,
        Some("false") => return false,
        _ => {}
    }
    match error.status {
        None => true,
        Some(s) => matches!(s, 408 | 409 | 429) || s >= 500,
    }
}

/// `Number.parseFloat`: the longest numeric prefix, NaN when there is none.
pub fn parse_float(text: &str) -> f64 {
    let t = text.trim_start();
    for end in (1..=t.len()).rev().filter(|e| t.is_char_boundary(*e)) {
        let candidate = &t[..end];
        if candidate.ends_with(['e', 'E', '+', '-']) && !candidate.ends_with(|c: char| c.is_ascii_digit()) {
            continue;
        }
        if let Ok(v) = candidate.parse::<f64>()
            && !candidate.contains(|c: char| c.is_ascii_alphabetic() && c != 'e' && c != 'E')
        {
            return v;
        }
    }
    f64::NAN
}

fn validate(delay: f64, max: Option<f64>, message: &str) -> Result<f64, String> {
    let max = max.unwrap_or(DEFAULT_MAX_RETRY_DELAY_MS);
    if max > 0.0 && delay > max {
        return Err(format!("Server requested {}s retry delay (max: {}s). {message}", (delay / 1000.0).ceil(), (max / 1000.0).ceil()));
    }
    Ok(delay)
}

pub fn retry_delay_ms(error: &ApiError, retry_index: u32, max: Option<f64>) -> Result<f64, String> {
    if let Some(ms) = header(&error.headers, "retry-after-ms").filter(|v| !v.is_empty()) {
        let v = parse_float(ms);
        if v.is_finite() {
            return validate(v, max, &error.message);
        }
    }
    if let Some(ra) = header(&error.headers, "retry-after").filter(|v| !v.is_empty()) {
        let seconds = parse_float(ra);
        let delay = if seconds.is_nan() {
            httpdate::parse_http_date(ra).map_or(f64::NAN, |t| {
                let target = t.duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
                target - super::now_ms()
            })
        } else {
            seconds * 1000.0
        };
        if delay.is_finite() {
            return validate(delay, max, &error.message);
        }
    }
    let exponential = (0.5 * 2f64.powi(retry_index as i32)).min(8.0) * 1000.0;
    let jitter = f64::from(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.subsec_nanos()) % 1000) / 1000.0;
    Ok(exponential * (1.0 - jitter * 0.25))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn err(status: u16, pairs: &[(&'static str, &'static str)]) -> ApiError {
        let mut headers = HeaderMap::new();
        for (k, v) in pairs {
            headers.insert(*k, v.parse().unwrap());
        }
        ApiError { status: Some(status), headers, message: format!("{status} x") }
    }

    #[test]
    fn retryable_statuses_and_header_override() {
        assert!(is_retryable(&err(529, &[])));
        assert!(is_retryable(&err(429, &[])));
        assert!(!is_retryable(&err(400, &[])));
        assert!(!is_retryable(&err(500, &[("x-should-retry", "false")])));
        assert!(is_retryable(&err(400, &[("x-should-retry", "true")])));
    }

    #[test]
    fn server_delay_is_capped_with_pi_wording() {
        assert_eq!(retry_delay_ms(&err(429, &[("retry-after-ms", "250.5ms")]), 0, None), Ok(250.5));
        assert_eq!(retry_delay_ms(&err(429, &[("retry-after", "2")]), 0, None), Ok(2000.0));
        assert_eq!(
            retry_delay_ms(&err(429, &[("retry-after", "30")]), 0, Some(100.0)),
            Err("Server requested 30s retry delay (max: 1s). 429 x".to_owned())
        );
        let backoff = retry_delay_ms(&err(500, &[]), 2, None).unwrap();
        assert!((1500.0..=2000.0).contains(&backoff));
    }

    #[test]
    fn parse_float_prefix() {
        assert_eq!(parse_float("1.5abc"), 1.5);
        assert_eq!(parse_float("  7"), 7.0);
        assert_eq!(parse_float("1e3x"), 1000.0);
        assert!(parse_float("abc").is_nan());
        assert!(parse_float("").is_nan());
    }
}
