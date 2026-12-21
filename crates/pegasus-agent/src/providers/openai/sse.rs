pub(super) struct Message {
    pub event: Option<String>,
    pub data: String,
}

#[derive(Default)]
pub(super) struct SdkSse {
    buffer: Vec<u8>,
    skip_lf: bool,
    event: Option<String>,
    data: Vec<String>,
}

impl SdkSse {
    pub fn push(&mut self, bytes: &[u8]) -> Vec<Message> {
        let lines = self.split_lines(bytes);
        lines.iter().filter_map(|line| self.decode(line)).collect()
    }

    pub fn finish(&mut self) -> Vec<Message> {
        self.skip_lf = false;
        let mut out = Vec::new();
        if !self.buffer.is_empty() {
            let line = String::from_utf8_lossy(&std::mem::take(&mut self.buffer)).into_owned();
            out.extend(self.decode(&line));
        }
        out.extend(self.decode(""));
        out
    }

    fn split_lines(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut lines = Vec::new();
        let mut i = 0;
        if self.skip_lf {
            self.skip_lf = false;
            if bytes.first() == Some(&b'\n') {
                i = 1;
            }
        }
        while i < bytes.len() {
            match bytes[i] {
                b'\n' => {
                    lines.push(String::from_utf8_lossy(&std::mem::take(&mut self.buffer)).into_owned());
                    i += 1;
                }
                b'\r' => {
                    lines.push(String::from_utf8_lossy(&std::mem::take(&mut self.buffer)).into_owned());
                    i += 1;
                    if i == bytes.len() {
                        self.skip_lf = true;
                    } else if bytes[i] == b'\n' {
                        i += 1;
                    }
                }
                byte => {
                    self.buffer.push(byte);
                    i += 1;
                }
            }
        }
        lines
    }

    fn decode(&mut self, line: &str) -> Option<Message> {
        if line.is_empty() {
            if self.event.as_deref().is_none_or(str::is_empty) && self.data.is_empty() {
                return None;
            }
            return Some(Message { event: self.event.take(), data: std::mem::take(&mut self.data).join("\n") });
        }
        if line.starts_with(':') {
            return None;
        }
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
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

    fn run(chunks: &[&[u8]]) -> Vec<(Option<String>, String)> {
        let mut decoder = SdkSse::default();
        let mut out: Vec<Message> = chunks.iter().flat_map(|c| decoder.push(c)).collect();
        out.extend(decoder.finish());
        out.into_iter().map(|m| (m.event, m.data)).collect()
    }

    #[test]
    fn crlf_split_across_chunks_is_one_line_break() {
        let got = run(&[b"event: a\r", b"\ndata: 1\r\n\r", b"\n"]);
        assert_eq!(got, vec![(Some("a".to_owned()), "1".to_owned())]);
    }

    #[test]
    fn unterminated_event_is_flushed_and_multibyte_survives_a_split() {
        let text = "data: h\u{e9}llo\n".as_bytes();
        let got = run(&[&text[..9], &text[9..]]);
        assert_eq!(got, vec![(None, "h\u{e9}llo".to_owned())]);
    }

    #[test]
    fn comments_and_unknown_fields_are_ignored() {
        assert_eq!(run(&[b": ping\nid: 7\n\ndata:x\n\n"]), vec![(None, "x".to_owned())]);
    }
}
