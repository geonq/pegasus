use super::{js_text, text_or};
use crate::providers::{js_trim, s, str_at};
use crate::session::Value;

pub(super) const REASONING_FIELDS: [&str; 3] = ["reasoning_content", "reasoning", "reasoning_text"];

#[derive(Debug, PartialEq)]
pub(super) enum Replay {
    Field(&'static str),
    Details(Vec<Value>),
    Opaque { field: Option<&'static str>, opaque: String },
}

fn known_field(name: &str) -> Option<&'static str> {
    REASONING_FIELDS.into_iter().find(|f| *f == name)
}

fn valid_common(d: &Value) -> bool {
    let ok = |k: &str, f: fn(&Value) -> bool| d.get(k).is_none_or(f);
    ok("id", |v| matches!(v, Value::Null | Value::String(_))) && ok("format", |v| matches!(v, Value::String(_))) && ok("index", |v| matches!(v, Value::Number(_)))
}

fn is_detail(d: &Value) -> bool {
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

pub(super) fn parse_detail(d: &Value) -> Option<Value> {
    if is_detail(d) {
        return Some(d.clone());
    }
    let signature_only = str_at(d, "type") == Some("reasoning.text") && d.get("text").is_none_or(|t| *t == Value::Null) && str_at(d, "signature").is_some_and(|x| !x.is_empty());
    if !signature_only || !valid_common(d) {
        return None;
    }
    let mut detail = d.clone();
    detail.set("text", s(""));
    Some(detail)
}

pub(super) fn append_detail(details: &mut Vec<Value>, detail: Value) {
    let kind = str_at(&detail, "type");
    if let Some(last) = details.last_mut()
        && kind == str_at(last, "type")
        && matches!(kind, Some("reasoning.text" | "reasoning.summary"))
        && (detail.get("index").is_none() || last.get("index").is_none() || detail.get("index") == last.get("index"))
    {
        let key = if kind == Some("reasoning.text") { "text" } else { "summary" };
        let joined = format!("{}{}", js_text(last.get(key)), js_text(detail.get(key)));
        last.set(key, s(joined));
        if kind == Some("reasoning.text") && !last.get("signature").is_some_and(Value::truthy) && let Some(sig) = detail.get("signature").filter(|v| v.truthy()) {
            last.set("signature", sig.clone());
        }
        if last.get("id").is_none_or(|v| *v == Value::Null) && let Some(id) = detail.get("id") {
            last.set("id", id.clone());
        }
        if !last.get("format").is_some_and(Value::truthy) && let Some(f) = detail.get("format") {
            last.set("format", f.clone());
        }
        if last.get("index").is_none() && let Some(i) = detail.get("index") {
            last.set("index", i.clone());
        }
        return;
    }
    details.push(detail);
}

fn decode_signature(signature: Option<&str>) -> Option<Replay> {
    let signature = signature?;
    if let Some(field) = known_field(signature) {
        return Some(Replay::Field(field));
    }
    if !signature.starts_with(['[', '{']) {
        return None;
    }
    match Value::parse(signature).ok()? {
        Value::Array(items) => (!items.is_empty() && items.iter().all(is_detail)).then_some(Replay::Details(items)),
        parsed => {
            let opaque = str_at(&parsed, "reasoning_opaque").filter(|o| !o.is_empty())?.to_owned();
            let field = match parsed.get("field") {
                None => None,
                Some(field) => Some(known_field(field.as_str()?)?),
            };
            Some(Replay::Opaque { field, opaque })
        }
    }
}

fn decode_legacy(signature: Option<&str>) -> Option<Value> {
    let parsed = Value::parse(signature.filter(|t| t.starts_with('{'))?).ok()?;
    let filled = |k: &str| str_at(&parsed, k).is_some_and(|v| !v.is_empty());
    (is_detail(&parsed) && str_at(&parsed, "type") == Some("reasoning.encrypted") && filled("id") && filled("data")).then_some(parsed)
}

pub(super) fn resolve_replay(thinking: &[&Value], calls: &[&Value]) -> Option<Replay> {
    let mut signatures: Vec<Option<Replay>> = thinking.iter().map(|b| decode_signature(str_at(b, "thinkingSignature"))).collect();
    if let Some(i) = signatures.iter().position(|r| matches!(r, Some(Replay::Details(_)))) {
        return signatures.swap_remove(i);
    }
    let legacy: Vec<Value> = calls.iter().filter_map(|c| decode_legacy(str_at(c, "thoughtSignature"))).collect();
    if !legacy.is_empty() {
        return Some(Replay::Details(legacy));
    }
    if let Some(i) = signatures.iter().rposition(|r| matches!(r, Some(Replay::Opaque { .. }))) {
        return signatures.swap_remove(i);
    }
    let first = thinking.iter().position(|b| !js_trim(text_or(b.get("thinking"))).is_empty())?;
    signatures.swap_remove(first)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(signature: &str) -> Value {
        crate::providers::obj([("thinking", s("t")), ("thinkingSignature", s(signature))])
    }

    #[test]
    fn replay_prefers_details_then_the_latest_opaque_then_the_field() {
        let field = block("reasoning");
        let first = block(r#"{"field":"reasoning_text","reasoning_opaque":"A"}"#);
        let last = block(r#"{"field":"reasoning","reasoning_opaque":"B"}"#);
        let details = block(r#"[{"type":"reasoning.text","text":"z"}]"#);
        assert_eq!(resolve_replay(&[&field], &[]), Some(Replay::Field("reasoning")));
        assert_eq!(resolve_replay(&[&field, &first, &last], &[]), Some(Replay::Opaque { field: Some("reasoning"), opaque: "B".to_owned() }));
        assert!(matches!(resolve_replay(&[&last, &details], &[]), Some(Replay::Details(_))));
        assert_eq!(resolve_replay(&[&block(r#"{"field":"bad","reasoning_opaque":"A"}"#)], &[]), None);
    }

    #[test]
    fn details_merge_only_within_one_index() {
        let mut details = Vec::new();
        for raw in [
            r#"{"type":"reasoning.text","text":"a","index":0}"#,
            r#"{"type":"reasoning.text","text":"b","index":1}"#,
            r#"{"type":"reasoning.text","signature":"S","index":1}"#,
        ] {
            append_detail(&mut details, parse_detail(&Value::parse(raw).unwrap()).unwrap());
        }
        assert_eq!(
            Value::Array(details).to_js_string(),
            r#"[{"type":"reasoning.text","text":"a","index":0},{"type":"reasoning.text","text":"b","index":1,"signature":"S"}]"#
        );
    }
}
