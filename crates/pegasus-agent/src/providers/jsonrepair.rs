//! Port of pi-ai `utils/json-parse.ts`: tolerant parsing of model-produced JSON.

use super::v8json::v8_json_error;
use super::{js_trim, obj};
use crate::session::Value;

/// Escapes raw control characters inside strings and doubles backslashes before invalid escapes.
pub fn repair_json(json: &str) -> String {
    let chars: Vec<char> = json.chars().collect();
    let mut out = String::with_capacity(json.len());
    let mut in_string = false;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if !in_string {
            out.push(c);
            in_string = c == '"';
            i += 1;
            continue;
        }
        if c == '"' {
            out.push(c);
            in_string = false;
        } else if c == '\\' {
            match chars.get(i + 1) {
                None => out.push_str("\\\\"),
                Some('u') if chars.get(i + 2..i + 6).is_some_and(|d| d.iter().all(char::is_ascii_hexdigit)) => {
                    out.push_str("\\u");
                    out.extend(&chars[i + 2..i + 6]);
                    i += 5;
                }
                Some(&n) if matches!(n, '"' | '\\' | '/' | 'b' | 'f' | 'n' | 'r' | 't') => {
                    out.push('\\');
                    out.push(n);
                    i += 1;
                }
                Some(_) => out.push_str("\\\\"),
            }
        } else if (c as u32) < 0x20 {
            match c {
                '\u{8}' => out.push_str("\\b"),
                '\u{c}' => out.push_str("\\f"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                _ => out.push_str(&format!("\\u{:04x}", c as u32)),
            }
        } else {
            out.push(c);
        }
        i += 1;
    }
    out
}

fn parse_or_v8_error(json: &str) -> Result<Value, String> {
    Value::parse(json).map_err(|e| v8_json_error(json).unwrap_or_else(|| e.to_string()))
}

/// `JSON.parse` with one repair attempt; errors read like the V8 `SyntaxError` pi shows.
pub fn parse_json_with_repair(json: &str) -> Result<Value, String> {
    let first = match parse_or_v8_error(json) {
        Ok(v) => return Ok(v),
        Err(e) => e,
    };
    let repaired = repair_json(json);
    if repaired == json { Err(first) } else { parse_or_v8_error(&repaired) }
}

/// The arguments of a finished tool call: `{}` plus an error text for the model when the text is not a JSON object.
pub fn parse_tool_call_arguments(json: &str) -> (Value, Option<String>) {
    if js_trim(json).is_empty() {
        return (obj([]), None);
    }
    let failure = match parse_json_with_repair(json) {
        Ok(v @ Value::Object(_)) => return (v, None),
        Ok(_) => "Tool arguments must be a JSON object".to_owned(),
        Err(e) => e,
    };
    (obj([]), Some(format!("{failure}\n\nReceived arguments:\n{json}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repairs_like_pi_ai() {
        assert_eq!(repair_json("{\"a\": \"x\\dy\n\"}"), "{\"a\": \"x\\\\dy\\n\"}");
        assert_eq!(repair_json("\"\\u00e9\\u00zz\""), "\"\\u00e9\\\\u00zz\"");
        assert_eq!(repair_json("\"tail\\"), "\"tail\\\\");
        assert_eq!(repair_json("{\"a\":1}"), "{\"a\":1}");
    }

    #[test]
    fn arguments_must_be_an_object() {
        assert_eq!(parse_tool_call_arguments("  ").0.to_js_string(), "{}");
        assert_eq!(parse_tool_call_arguments("{\"a\": \"\\d\"}").0.to_js_string(), "{\"a\":\"\\\\d\"}");
        let (args, err) = parse_tool_call_arguments("[1]");
        assert_eq!(args.to_js_string(), "{}");
        assert_eq!(err.unwrap(), "Tool arguments must be a JSON object\n\nReceived arguments:\n[1]");
    }
}
