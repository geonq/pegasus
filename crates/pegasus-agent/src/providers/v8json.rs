//! The message V8 (Node 24) gives a failed `JSON.parse`. Provider errors quote it, so parity needs the same text.
//! shortcut: lone-surrogate `\ud800` escapes are accepted by JS but not representable in a Rust `String`; they fail here.

struct P<'a> {
    s: &'a [u16],
    i: usize,
}

type R<T> = Result<T, Fail>;

enum Fail {
    Token(usize),
    Msg(String),
}

fn at(s: &[u16], i: usize) -> Option<u16> {
    s.get(i).copied()
}

fn lc(s: &[u16], pos: usize) -> (usize, usize) {
    let (mut line, mut start, mut i) = (1, 0, 0);
    while i < pos {
        let c = s[i];
        if c == 10 || (c == 13 && at(s, i + 1) != Some(10)) {
            line += 1;
            start = i + 1;
        }
        i += 1;
    }
    (line, pos - start + 1)
}

fn with_pos(s: &[u16], what: &str, pos: usize) -> Fail {
    let (line, col) = lc(s, pos);
    let joiner = if what.ends_with("after JSON") { "" } else { " in JSON" };
    Fail::Msg(format!("{what}{joiner} at position {pos} (line {line} column {col})"))
}

impl P<'_> {
    fn ws(&mut self) {
        while matches!(at(self.s, self.i), Some(9 | 10 | 13 | 32)) {
            self.i += 1;
        }
    }

    fn value(&mut self) -> R<()> {
        self.ws();
        match at(self.s, self.i) {
            None => Err(Fail::Msg("Unexpected end of JSON input".into())),
            Some(0x7b) => self.object(),
            Some(0x5b) => self.array(),
            Some(0x22) => self.string(),
            Some(c) if c == 0x2d || (0x30..=0x39).contains(&c) => self.number(),
            Some(0x74) => self.literal("true"),
            Some(0x66) => self.literal("false"),
            Some(0x6e) => self.literal("null"),
            Some(_) => Err(Fail::Token(self.i)),
        }
    }

    fn literal(&mut self, word: &str) -> R<()> {
        for b in word.bytes() {
            match at(self.s, self.i) {
                Some(c) if c == u16::from(b) => self.i += 1,
                None => return Err(Fail::Msg("Unexpected end of JSON input".into())),
                Some(_) => return Err(Fail::Token(self.i)),
            }
        }
        Ok(())
    }

    fn number(&mut self) -> R<()> {
        let digit = |c: Option<u16>| c.is_some_and(|c| (0x30..=0x39).contains(&c));
        if at(self.s, self.i) == Some(0x2d) {
            self.i += 1;
            if !digit(at(self.s, self.i)) {
                return Err(with_pos(self.s, "No number after minus sign", self.i));
            }
        }
        if at(self.s, self.i) == Some(0x30) {
            self.i += 1;
            if digit(at(self.s, self.i)) {
                return Err(with_pos(self.s, "Unexpected number", self.i));
            }
        } else {
            while digit(at(self.s, self.i)) {
                self.i += 1;
            }
        }
        if at(self.s, self.i) == Some(0x2e) {
            self.i += 1;
            if !digit(at(self.s, self.i)) {
                return Err(with_pos(self.s, "Unterminated fractional number", self.i));
            }
            while digit(at(self.s, self.i)) {
                self.i += 1;
            }
        }
        if matches!(at(self.s, self.i), Some(0x65 | 0x45)) {
            self.i += 1;
            if matches!(at(self.s, self.i), Some(0x2b | 0x2d)) {
                self.i += 1;
            }
            if !digit(at(self.s, self.i)) {
                return Err(with_pos(self.s, "Exponent part is missing a number", self.i));
            }
            while digit(at(self.s, self.i)) {
                self.i += 1;
            }
        }
        Ok(())
    }

    fn string(&mut self) -> R<()> {
        self.i += 1;
        loop {
            match at(self.s, self.i) {
                None => return Err(with_pos(self.s, "Unterminated string", self.i)),
                Some(0x22) => {
                    self.i += 1;
                    return Ok(());
                }
                Some(c) if c < 0x20 => return Err(with_pos(self.s, "Bad control character in string literal", self.i)),
                Some(0x5c) => {
                    self.i += 1;
                    match at(self.s, self.i) {
                        None => return Err(Fail::Msg("Unexpected end of JSON input".into())),
                        Some(0x22 | 0x5c | 0x2f | 0x62 | 0x66 | 0x6e | 0x72 | 0x74) => self.i += 1,
                        Some(0x75) => {
                            self.i += 1;
                            for _ in 0..4 {
                                match at(self.s, self.i) {
                                    Some(h) if char::from_u32(u32::from(h)).is_some_and(|c| c.is_ascii_hexdigit()) => self.i += 1,
                                    None => return Err(Fail::Msg("Unexpected end of JSON input".into())),
                                    Some(_) => return Err(with_pos(self.s, "Bad Unicode escape", self.i)),
                                }
                            }
                        }
                        Some(_) => return Err(with_pos(self.s, "Bad escaped character", self.i)),
                    }
                }
                Some(_) => self.i += 1,
            }
        }
    }

    fn array(&mut self) -> R<()> {
        self.i += 1;
        self.ws();
        if at(self.s, self.i) == Some(0x5d) {
            self.i += 1;
            return Ok(());
        }
        loop {
            self.value()?;
            self.ws();
            match at(self.s, self.i) {
                Some(0x2c) => self.i += 1,
                Some(0x5d) => {
                    self.i += 1;
                    return Ok(());
                }
                _ => return Err(self.ctx_after("Expected ',' or ']' after array element")),
            }
        }
    }

    fn ctx_after(&self, what: &str) -> Fail {
        with_pos(self.s, what, self.i)
    }

    fn key(&mut self, what: &str) -> R<()> {
        self.ws();
        if at(self.s, self.i) == Some(0x22) { self.string() } else { Err(self.ctx_after(what)) }
    }

    fn object(&mut self) -> R<()> {
        self.i += 1;
        self.ws();
        if at(self.s, self.i) == Some(0x7d) {
            self.i += 1;
            return Ok(());
        }
        self.key("Expected property name or '}'")?;
        loop {
            self.ws();
            if at(self.s, self.i) != Some(0x3a) {
                return Err(self.ctx_after("Expected ':' after property name"));
            }
            self.i += 1;
            self.value()?;
            self.ws();
            match at(self.s, self.i) {
                Some(0x2c) => {
                    self.i += 1;
                    self.key("Expected double-quoted property name")?;
                }
                Some(0x7d) => {
                    self.i += 1;
                    return Ok(());
                }
                _ => return Err(self.ctx_after("Expected ',' or '}' after property value")),
            }
        }
    }
}

fn unit_str(s: &[u16]) -> String {
    String::from_utf16_lossy(s)
}

fn token_message(s: &[u16], pos: usize) -> String {
    let token = unit_str(&s[pos..pos + 1]);
    let all = unit_str(s);
    if matches!(all.as_str(), "NaN" | "Infinity" | "undefined" | "[object Object]") {
        return format!("\"{all}\" is not valid JSON");
    }
    if s.len() < 21 {
        return format!("Unexpected token '{token}', \"{all}\" is not valid JSON");
    }
    let start = pos.saturating_sub(10);
    let end = (pos + 10).min(s.len());
    let body = unit_str(&s[start..end]);
    match (start == 0, end == s.len()) {
        (true, _) => format!("Unexpected token '{token}', \"{body}\"... is not valid JSON"),
        (false, true) => format!("Unexpected token '{token}', ...\"{body}\" is not valid JSON"),
        (false, false) => format!("Unexpected token '{token}', ...\"{body}\"... is not valid JSON"),
    }
}

/// `Ok(())` when `JSON.parse` accepts `text`, else the `SyntaxError` message V8 gives.
pub fn v8_json_error(text: &str) -> Option<String> {
    let s: Vec<u16> = text.encode_utf16().collect();
    let mut p = P { s: &s, i: 0 };
    let result = p.value().and_then(|()| {
        p.ws();
        if p.i < s.len() { Err(with_pos(&s, "Unexpected non-whitespace character after JSON", p.i)) } else { Ok(()) }
    });
    match result {
        Ok(()) => None,
        Err(Fail::Msg(m)) => Some(m),
        Err(Fail::Token(pos)) => Some(token_message(&s, pos)),
    }
}

#[cfg(test)]
mod tests {
    use super::v8_json_error;
    use crate::session::Value;

    #[test]
    fn matches_node_messages() {
        let fixture = include_str!("../../tests/fixtures/anthropic/v8-json-errors.json");
        let cases = Value::parse(fixture).unwrap();
        let mut checked = 0;
        for case in cases.as_array().unwrap() {
            let input = case.get("input").and_then(Value::as_str).unwrap();
            let expected = case.get("message").and_then(Value::as_str);
            assert_eq!(v8_json_error(input).as_deref(), expected, "input {input:?}");
            checked += 1;
        }
        assert!(checked > 50);
    }
}
