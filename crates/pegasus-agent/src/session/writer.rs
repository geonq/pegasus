
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use super::{CURRENT_SESSION_VERSION, Value};

pub struct SessionFile {
    path: PathBuf,
    entries: Vec<Value>,
    flushed: bool,
    persist: bool,
}

impl SessionFile {
    pub fn create(path: impl Into<PathBuf>, header: Value) -> SessionFile {
        SessionFile { path: path.into(), entries: vec![header], flushed: false, persist: true }
    }

    pub fn in_memory(header: Value) -> SessionFile {
        SessionFile { path: PathBuf::new(), entries: vec![header], flushed: false, persist: false }
    }

    pub fn restore(path: impl Into<PathBuf>, entries: Vec<Value>, flushed: bool, persist: bool) -> SessionFile {
        SessionFile { path: path.into(), entries, flushed, persist }
    }

    pub fn set_path(&mut self, path: impl Into<PathBuf>) {
        self.path = path.into();
    }

    pub fn set_flushed(&mut self, flushed: bool) {
        self.flushed = flushed;
    }

    pub fn entries_mut(&mut self) -> &mut Vec<Value> {
        &mut self.entries
    }

    pub fn open(path: impl Into<PathBuf>) -> io::Result<SessionFile> {
        let path = path.into();
        let entries = load_entries(&path)?;
        let Some(header) = entries.first() else {
            return Err(invalid(format!("not a pi session: {}", path.display())));
        };
        let version = match header.get("version") {
            Some(Value::Number(v)) => *v,
            _ => 1.0,
        };
        // shortcut: the bare file refuses v1/v2; `SessionManager` (tree.rs) migrates them and rewrites the file.
        if version < f64::from(CURRENT_SESSION_VERSION) {
            return Err(invalid(format!("session version {version} needs migration: {}", path.display())));
        }
        Ok(SessionFile { path, entries, flushed: true, persist: true })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn entries(&self) -> &[Value] {
        &self.entries
    }

    pub fn append(&mut self, entry: Value) -> io::Result<()> {
        self.entries.push(entry);
        let result = self.persist_last();
        if result.is_err() {
            self.entries.pop();
        }
        result
    }

    fn persist_last(&mut self) -> io::Result<()> {
        if !self.persist {
            return Ok(());
        }
        if self.flushed {
            let line = js_line(self.entries.last().expect("append pushed an entry"));
            return OpenOptions::new().append(true).create(true).open(&self.path)?.write_all(line.as_bytes());
        }
        if !self.has_conversation() {
            return Ok(());
        }
        make_parent_dir(&self.path)?;
        let mut file = OpenOptions::new().write(true).create_new(true).open(&self.path)?;
        file.write_all(self.serialize().as_bytes())?;
        self.flushed = true;
        Ok(())
    }

    pub fn rewrite(&mut self) -> io::Result<()> {
        if !self.persist {
            return Ok(());
        }
        make_parent_dir(&self.path)?;
        atomic_write(&self.path, self.serialize().as_bytes())?;
        self.flushed = true;
        Ok(())
    }

    pub fn has_conversation(&self) -> bool {
        self.entries.iter().any(|e| {
            e.get("type").and_then(Value::as_str) == Some("message")
                && matches!(e.get("message").and_then(|m| m.get("role")).and_then(Value::as_str), Some("user" | "assistant"))
        })
    }

    fn serialize(&self) -> String {
        self.entries.iter().map(js_line).collect()
    }
}

fn make_parent_dir(path: &Path) -> io::Result<()> {
    match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => fs::create_dir_all(dir),
        _ => Ok(()),
    }
}

fn js_line(entry: &Value) -> String {
    let mut line = entry.to_js_string();
    line.push('\n');
    line
}

pub fn load_entries(path: &Path) -> io::Result<Vec<Value>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let text = String::from_utf8_lossy(&bytes);
    let entries: Vec<Value> =
        text.split('\n').filter(|line| !line.trim().is_empty()).filter_map(|line| Value::parse(line).ok()).collect();
    let Some(header) = entries.first() else { return Ok(entries) };
    if header.get("type").and_then(Value::as_str) != Some("session") || header.get("id").and_then(Value::as_str).is_none() {
        return Ok(Vec::new());
    }
    if !text.ends_with('\n') {
        OpenOptions::new().append(true).open(path)?.write_all(b"\n")?;
    }
    Ok(entries)
}

fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".{}.{}.tmp", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
    let tmp = PathBuf::from(name);
    let result = (|| {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result?;
    #[cfg(unix)]
    if let Some(dir) = path.parent() {
        let _ = fs::File::open(dir).and_then(|d| d.sync_all());
    }
    Ok(())
}

fn invalid(message: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pegasus-agent-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn v(text: &str) -> Value {
        Value::parse(text).unwrap()
    }

    const HEADER: &str = r#"{"type":"session","version":3,"id":"s1","timestamp":"t","cwd":"C:\\w"}"#;

    #[test]
    fn defers_file_until_conversation_then_appends() {
        let dir = temp_dir("defer");
        let path = dir.join("s.jsonl");
        let mut session = SessionFile::create(&path, v(HEADER));
        session.append(v(r#"{"type":"model_change","id":"a","parentId":null,"provider":"p","modelId":"m"}"#)).unwrap();
        assert!(!path.exists());
        session.append(v(r#"{"type":"message","id":"b","parentId":"a","message":{"role":"user","content":"hi"}}"#)).unwrap();
        session.append(v(r#"{"type":"label","id":"c","parentId":"b","targetId":"b","label":"x"}"#)).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert_eq!(text.lines().count(), 4);
        assert!(text.starts_with(HEADER) && text.ends_with("\"label\":\"x\"}\n"));
    }

    #[test]
    fn first_flush_refuses_existing_file_and_rolls_back() {
        let dir = temp_dir("exists");
        let path = dir.join("s.jsonl");
        fs::write(&path, "other").unwrap();
        let mut session = SessionFile::create(&path, v(HEADER));
        let err = session.append(v(r#"{"type":"message","id":"b","parentId":null,"message":{"role":"assistant"}}"#));
        assert_eq!(err.unwrap_err().kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(session.entries().len(), 1);
        assert_eq!(fs::read_to_string(&path).unwrap(), "other");
    }

    #[test]
    fn open_repairs_torn_line_and_skips_malformed() {
        let dir = temp_dir("torn");
        let path = dir.join("s.jsonl");
        fs::write(&path, format!("{HEADER}\n\nnot json\n{{\"type\":\"x\",\"id\":\"a\"}}")).unwrap();
        let session = SessionFile::open(&path).unwrap();
        assert_eq!(session.entries().len(), 2);
        assert!(fs::read_to_string(&path).unwrap().ends_with("\"id\":\"a\"}\n"));
    }

    #[test]
    fn open_rejects_non_session_and_old_versions() {
        let dir = temp_dir("reject");
        let bad = dir.join("bad.jsonl");
        fs::write(&bad, "{\"type\":\"message\",\"id\":\"a\"}").unwrap();
        assert_eq!(SessionFile::open(&bad).err().unwrap().kind(), io::ErrorKind::InvalidData);
        assert_eq!(fs::read_to_string(&bad).unwrap(), "{\"type\":\"message\",\"id\":\"a\"}");
        let old = dir.join("old.jsonl");
        fs::write(&old, "{\"type\":\"session\",\"version\":2,\"id\":\"s\"}\n").unwrap();
        assert_eq!(SessionFile::open(&old).err().unwrap().kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn rewrite_replaces_file_and_leaves_no_temp() {
        let dir = temp_dir("rewrite");
        let path = dir.join("s.jsonl");
        fs::write(&path, format!("{HEADER}\nbroken\n{{\"type\":\"x\",\"id\":\"a\"}}\n")).unwrap();
        let mut session = SessionFile::open(&path).unwrap();
        session.rewrite().unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), format!("{HEADER}\n{{\"type\":\"x\",\"id\":\"a\"}}\n"));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    }
}
