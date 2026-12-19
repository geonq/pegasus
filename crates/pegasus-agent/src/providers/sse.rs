//! Port of the SSE line decoder in pi-ai `anthropic-messages.ts`, quirks included:
//! a CRLF split across two chunks reads as two line breaks, and `raw` is not cleared by an empty flush.

#[derive(Debug, Clone, PartialEq)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: String,
    pub raw: Vec<String>,
}

#[derive(Default)]
pub struct SseDecoder {
    event: Option<String>,
    data: Vec<String>,
    raw: Vec<String>,
    buffer: String,
    incomplete: Vec<u8>,
}

impl SseDecoder {
    pub fn push(&mut self, bytes: &[u8]) -> Vec<SseEvent> {
        self.decode_text(bytes);
        self.drain_lines()
    }

    /// End of body: flush the TextDecoder, the unterminated last line and the pending event.
    pub fn finish(&mut self) -> Vec<SseEvent> {
        if !self.incomplete.is_empty() {
            self.incomplete.clear();
            self.buffer.push('\u{fffd}');
        }
        let mut events = self.drain_lines();
        if !self.buffer.is_empty() {
            let line = std::mem::take(&mut self.buffer);
            events.extend(self.decode_line(&line));
        }
        events.extend(self.flush());
        events
    }

    fn decode_text(&mut self, bytes: &[u8]) {
        let mut input = std::mem::take(&mut self.incomplete);
        input.extend_from_slice(bytes);
        let mut rest = &input[..];
        loop {
            match std::str::from_utf8(rest) {
                Ok(text) => {
                    self.buffer.push_str(text);
                    return;
                }
                Err(e) => {
                    let (valid, tail) = rest.split_at(e.valid_up_to());
                    self.buffer.push_str(std::str::from_utf8(valid).unwrap_or_default());
                    match e.error_len() {
                        None => {
                            self.incomplete = tail.to_vec();
                            return;
                        }
                        Some(n) => {
                            self.buffer.push('\u{fffd}');
                            rest = &tail[n..];
                        }
                    }
                }
            }
        }
    }

    fn drain_lines(&mut self) -> Vec<SseEvent> {
        let mut events = Vec::new();
        let mut start = 0;
        let buffer = std::mem::take(&mut self.buffer);
        while let Some(rel) = buffer[start..].find(['\r', '\n']) {
            let at = start + rel;
            let mut next = at + 1;
            if buffer.as_bytes()[at] == b'\r' && buffer.as_bytes().get(next) == Some(&b'\n') {
                next += 1;
            }
            events.extend(self.decode_line(&buffer[start..at]));
            start = next;
        }
        self.buffer = buffer[start..].to_owned();
        events
    }

    fn flush(&mut self) -> Option<SseEvent> {
        if self.event.as_deref().is_none_or(str::is_empty) && self.data.is_empty() {
            return None;
        }
        Some(SseEvent {
            event: self.event.take(),
            data: std::mem::take(&mut self.data).join("\n"),
            raw: std::mem::take(&mut self.raw),
        })
    }

    fn decode_line(&mut self, line: &str) -> Option<SseEvent> {
        if line.is_empty() {
            return self.flush();
        }
        self.raw.push(line.to_owned());
        if line.starts_with(':') {
            return None;
        }
        let (field, value) = match line.find(':') {
            Some(i) => (&line[..i], &line[i + 1..]),
            None => (line, ""),
        };
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "event" => self.event = Some(value.to_owned()),
            "data" => self.data.push(value.to_owned()),
            _ => {}
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(chunks: &[&[u8]]) -> Vec<SseEvent> {
        let mut d = SseDecoder::default();
        let mut out = Vec::new();
        for c in chunks {
            out.extend(d.push(c));
        }
        out.extend(d.finish());
        out
    }

    #[test]
    fn crlf_split_across_chunks_reads_as_two_breaks() {
        let events = run(&[b"event: a\r", b"\ndata: x\r\n\r\n"]);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0], SseEvent { event: Some("a".into()), data: String::new(), raw: vec!["event: a".into()] });
        assert_eq!(events[1].data, "x");
    }

    #[test]
    fn comment_raw_survives_empty_flush_and_utf8_split() {
        let events = run(&[b": hi\n\nevent: e\ndata: \xc3", b"\xa9\n", b"\ndata: tail"]);
        assert_eq!(events[0].raw, vec![": hi", "event: e", "data: é"]);
        assert_eq!(events[1].data, "tail");
        assert_eq!(events[1].event, None);
    }

    #[test]
    fn invalid_bytes_become_replacement_chars() {
        assert_eq!(run(&[b"data: a\xffb\n\n"])[0].data, "a\u{fffd}b");
        assert_eq!(run(&[b"data: a\xe2\x82"])[0].data, "a\u{fffd}");
    }
}
