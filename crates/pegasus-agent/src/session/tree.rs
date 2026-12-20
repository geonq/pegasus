
use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};

use super::context::{
    Leaf, Projection, build_context_entries, build_session_projection, current_system_message, id_of, message_role, obj,
    parent_of, text, type_of,
};
use super::env::Env;
use super::writer::{SessionFile, load_entries};
use super::{CURRENT_SESSION_VERSION, Value};

pub(super) fn err(message: impl Into<String>) -> io::Error {
    io::Error::other(message.into())
}

pub(super) fn not_found(id: &str) -> io::Error {
    err(format!("Entry {id} not found"))
}

pub fn assert_valid_session_id(id: &str) -> io::Result<()> {
    let edge = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric());
    let inner = id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if edge(id.chars().next()) && edge(id.chars().next_back()) && inner {
        return Ok(());
    }
    Err(err("Session id must be non-empty, contain only alphanumeric characters, '-', '_', and '.', and start and end with an alphanumeric character"))
}

#[derive(Default, Clone)]
pub struct NewSessionOptions {
    pub id: Option<String>,
    pub parent_session: Option<String>,
}

pub(super) struct Label {
    pub(super) target: String,
    pub(super) label: String,
    pub(super) timestamp: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TreeNode {
    pub entry: Value,
    pub children: Vec<usize>,
    pub label: Option<String>,
    pub label_timestamp: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Tree {
    pub nodes: Vec<TreeNode>,
    pub roots: Vec<usize>,
}

#[derive(Default)]
pub struct BranchSummary {
    pub summary: String,
    pub details: Option<Value>,
    pub usage: Option<Value>,
    pub from_extension: bool,
}

#[derive(Default)]
pub struct NavigateOptions {
    pub summary: Option<BranchSummary>,
    pub label: Option<String>,
}

#[derive(Debug, Default, PartialEq)]
pub struct NavigateResult {
    pub editor_text: Option<String>,
    pub summary_entry_id: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
pub enum ForkPosition {
    Before,
    At,
}

pub struct SessionManager {
    pub(super) file: SessionFile,
    pub(super) session_id: String,
    pub(super) cwd: String,
    pub(super) session_dir: PathBuf,
    pub(super) persist: bool,
    pub(super) by_id: HashMap<String, usize>,
    pub(super) labels: Vec<Label>,
    pub(super) leaf_id: Option<String>,
    pub(super) env: Env,
}

impl SessionManager {
    fn blank(cwd: &str, session_dir: &Path, persist: bool, env: Env) -> io::Result<SessionManager> {
        if persist && !session_dir.as_os_str().is_empty() {
            std::fs::create_dir_all(session_dir)?;
        }
        Ok(SessionManager {
            file: SessionFile::in_memory(Value::Null),
            session_id: String::new(),
            cwd: cwd.to_owned(),
            session_dir: if persist { session_dir.to_owned() } else { PathBuf::new() },
            persist,
            by_id: HashMap::new(),
            labels: Vec::new(),
            leaf_id: None,
            env,
        })
    }

    pub fn create(cwd: &str, session_dir: &Path, options: NewSessionOptions, env: Env) -> io::Result<SessionManager> {
        let mut manager = SessionManager::blank(cwd, session_dir, true, env)?;
        manager.new_session(options)?;
        Ok(manager)
    }

    pub fn in_memory(cwd: &str, options: NewSessionOptions, entries: Vec<Value>, env: Env) -> io::Result<SessionManager> {
        let mut manager = SessionManager::blank(cwd, Path::new(""), false, env)?;
        if entries.is_empty() {
            manager.new_session(options)?;
        } else {
            manager.load_entries(entries, options)?;
        }
        Ok(manager)
    }

    pub fn open(path: &Path, session_dir: Option<&Path>, cwd_override: Option<&str>, env: Env) -> io::Result<SessionManager> {
        let header_cwd = || -> Option<String> {
            let entries = load_entries_peek(path)?;
            entries.first().and_then(|h| h.get("cwd")).and_then(Value::as_str).map(str::to_owned)
        };
        let cwd = match cwd_override {
            Some(cwd) => cwd.to_owned(),
            None => header_cwd().unwrap_or_else(|| std::env::current_dir().map(|d| d.display().to_string()).unwrap_or_default()),
        };
        let dir = session_dir.map(Path::to_owned).or_else(|| path.parent().map(Path::to_owned)).unwrap_or_default();
        let mut manager = SessionManager::blank(&cwd, &dir, true, env)?;
        manager.set_session_file(path)?;
        Ok(manager)
    }

    pub fn fork_from(
        source: &Path,
        target_cwd: &str,
        session_dir: &Path,
        options: NewSessionOptions,
        env: Env,
    ) -> io::Result<SessionManager> {
        let source_entries = load_entries(source)?;
        if source_entries.is_empty() {
            return Err(err(format!("Cannot fork: source session file is empty or invalid: {}", source.display())));
        }
        if !source_entries.iter().any(|e| type_of(e) == "session") {
            return Err(err(format!("Cannot fork: source session has no header: {}", source.display())));
        }
        std::fs::create_dir_all(session_dir)?;
        if let Some(id) = &options.id {
            assert_valid_session_id(id)?;
        }
        let id = match options.id {
            Some(id) => id,
            None => env.uuid_v7()?,
        };
        let timestamp = env.iso_now();
        let file = session_dir.join(session_file_name(&timestamp, &id));
        let header = new_header(&id, &timestamp, target_cwd, Some(&source.display().to_string()));
        let mut bytes = header.to_js_string() + "\n";
        for entry in source_entries.iter().filter(|e| type_of(e) != "session") {
            bytes.push_str(&entry.to_js_string());
            bytes.push('\n');
        }
        std::fs::OpenOptions::new().write(true).create_new(true).open(&file).and_then(|mut f| io::Write::write_all(&mut f, bytes.as_bytes()))?;
        SessionManager::open(&file, Some(session_dir), Some(target_cwd), env)
    }

    pub fn set_session_file(&mut self, path: &Path) -> io::Result<()> {
        if !path.exists() {
            self.new_session(NewSessionOptions::default())?;
            self.file.set_path(path);
            return Ok(());
        }
        let entries = load_entries(path)?;
        if entries.is_empty() {
            if std::fs::metadata(path)?.len() > 0 {
                return Err(err(format!("Session file is not a valid pi session: {}", path.display())));
            }
            self.new_session(NewSessionOptions::default())?;
            self.file.set_path(path);
            self.file.rewrite()?;
            self.file.set_flushed(true);
            return Ok(());
        }
        self.file = SessionFile::restore(path, Vec::new(), false, true);
        self.load_entries(entries, NewSessionOptions::default())?;
        self.file.set_flushed(true);
        Ok(())
    }

    pub fn new_session(&mut self, options: NewSessionOptions) -> io::Result<Option<PathBuf>> {
        if let Some(id) = &options.id {
            assert_valid_session_id(id)?;
        }
        self.session_id = match options.id {
            Some(id) => id,
            None => self.env.uuid_v7()?,
        };
        let timestamp = self.env.iso_now();
        let header = new_header(&self.session_id, &timestamp, &self.cwd, options.parent_session.as_deref());
        let path = self.persist.then(|| self.session_dir.join(session_file_name(&timestamp, &self.session_id)));
        self.file = match &path {
            Some(path) => SessionFile::create(path, header),
            None => SessionFile::in_memory(header),
        };
        self.by_id.clear();
        self.labels.clear();
        self.leaf_id = None;
        Ok(path)
    }

    fn load_entries(&mut self, entries: Vec<Value>, options: NewSessionOptions) -> io::Result<()> {
        let header = entries.iter().find(|e| type_of(e) == "session").cloned();
        let mut entries = entries;
        match header {
            Some(header) => {
                self.session_id = header.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
                let migrated = self.migrate(&mut entries);
                self.file = SessionFile::restore(self.file.path().to_owned(), entries, false, self.persist);
                if migrated {
                    self.file.rewrite()?;
                }
            }
            None => {
                self.new_session(options)?;
                self.file.entries_mut().extend(entries);
            }
        }
        self.build_index();
        Ok(())
    }

    fn migrate(&mut self, entries: &mut [Value]) -> bool {
        let version = entries
            .iter()
            .find(|e| type_of(e) == "session")
            .and_then(|h| h.get("version"))
            .and_then(Value::as_f64)
            .unwrap_or(1.0);
        if version >= f64::from(CURRENT_SESSION_VERSION) {
            return false;
        }
        if version < 2.0 {
            let mut ids = HashSet::new();
            let mut prev: Option<String> = None;
            let mut new_ids: Vec<Option<String>> = vec![None; entries.len()];
            for i in 0..entries.len() {
                if type_of(&entries[i]) == "session" {
                    entries[i].set("version", Value::Number(2.0));
                    continue;
                }
                let id = self.env.short_id(|id| ids.contains(id));
                ids.insert(id.clone());
                entries[i].set("id", Value::String(id.clone()));
                entries[i].set("parentId", prev.clone().map_or(Value::Null, Value::String));
                new_ids[i] = Some(id.clone());
                prev = Some(id);
                if type_of(&entries[i]) == "compaction"
                    && let Some(Value::Number(index)) = entries[i].get("firstKeptEntryIndex").cloned() {
                        let target = (index >= 0.0 && index.fract() == 0.0).then_some(index as usize).filter(|t| *t < entries.len());
                        if let Some(id) = target.filter(|t| type_of(&entries[*t]) != "session").and_then(|t| new_ids[t].clone()) {
                            entries[i].set("firstKeptEntryId", Value::String(id));
                        }
                        entries[i].remove("firstKeptEntryIndex");
                    }
            }
        }
        for entry in entries.iter_mut() {
            if type_of(entry) == "session" {
                entry.set("version", Value::Number(3.0));
            } else if type_of(entry) == "message" && message_role(entry) == "hookMessage"
                && let Some(message) = entry.get_mut("message") {
                    message.set("role", text("custom"));
                }
        }
        true
    }

    pub(super) fn build_index(&mut self) {
        self.by_id.clear();
        self.labels.clear();
        self.leaf_id = None;
        for (i, entry) in self.file.entries().iter().enumerate() {
            if type_of(entry) == "session" {
                continue;
            }
            let id = id_of(entry).to_owned();
            self.by_id.insert(id.clone(), i);
            self.leaf_id = Some(id);
            if type_of(entry) == "label" {
                let target = entry.get("targetId").and_then(Value::as_str).unwrap_or("").to_owned();
                match entry.get("label") {
                    Some(Value::String(label)) if !label.is_empty() => {
                        set_label(&mut self.labels, target, label.clone(), entry.get("timestamp").cloned().unwrap_or(Value::Null));
                    }
                    _ => self.labels.retain(|l| l.target != target),
                }
            }
        }
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn session_file(&self) -> Option<&Path> {
        self.persist.then(|| self.file.path())
    }

    pub fn session_dir(&self) -> &Path {
        &self.session_dir
    }

    pub fn cwd(&self) -> &str {
        &self.cwd
    }

    pub fn is_persisted(&self) -> bool {
        self.persist
    }

    pub fn leaf_id(&self) -> Option<&str> {
        self.leaf_id.as_deref()
    }

    pub fn header(&self) -> Option<&Value> {
        self.file.entries().iter().find(|e| type_of(e) == "session")
    }

    pub fn entry(&self, id: &str) -> Option<&Value> {
        self.by_id.get(id).map(|i| &self.file.entries()[*i])
    }

    pub fn leaf_entry(&self) -> Option<&Value> {
        self.leaf_id.as_deref().and_then(|id| self.entry(id))
    }

    pub fn entry_count(&self) -> usize {
        self.by_id.len()
    }

    pub fn entries(&self) -> Vec<&Value> {
        self.file.entries().iter().filter(|e| type_of(e) != "session").collect()
    }

    pub fn label(&self, id: &str) -> Option<&str> {
        self.labels.iter().find(|l| l.target == id).map(|l| l.label.as_str())
    }

    pub fn children(&self, parent_id: Option<&str>) -> Vec<&Value> {
        let entries = self.file.entries();
        entries
            .iter()
            .enumerate()
            .filter(|(i, e)| type_of(e) != "session" && self.by_id.get(id_of(e)) == Some(i))
            .map(|(_, e)| e)
            .filter(|e| match parent_id {
                Some(p) => e.get("parentId").and_then(Value::as_str) == Some(p),
                None => matches!(e.get("parentId"), Some(Value::Null)),
            })
            .collect()
    }

    pub fn branch(&self, from: Option<&str>) -> Vec<&Value> {
        let mut path = Vec::new();
        let mut current = from.or(self.leaf_id.as_deref()).and_then(|id| self.entry(id));
        while let Some(entry) = current {
            if path.len() > self.by_id.len() {
                break; // shortcut: a parentId cycle ends the walk, pi would loop forever.
            }
            path.push(entry);
            current = parent_of(entry).and_then(|p| self.entry(p));
        }
        path.reverse();
        path
    }

    pub fn session_projection(&self) -> Projection {
        let entries: Vec<Value> = self.entries().into_iter().cloned().collect();
        match self.leaf_id.as_deref() {
            Some(id) => build_session_projection(&entries, Leaf::Id(id)),
            None => build_session_projection(&entries, Leaf::Root),
        }
    }

    pub fn context_entries(&self) -> Vec<Value> {
        let entries: Vec<Value> = self.entries().into_iter().cloned().collect();
        let leaf = self.leaf_id.as_deref().map_or(Leaf::Root, Leaf::Id);
        build_context_entries(&entries, leaf).into_iter().cloned().collect()
    }

    pub fn tree(&self) -> Tree {
        let entries = self.entries();
        let mut nodes: Vec<TreeNode> = entries
            .iter()
            .map(|e| {
                let label = self.labels.iter().find(|l| l.target == id_of(e));
                TreeNode {
                    entry: (*e).clone(),
                    children: Vec::new(),
                    label: label.map(|l| l.label.clone()),
                    label_timestamp: label.map(|l| l.timestamp.clone()),
                }
            })
            .collect();
        let mut node_of: HashMap<&str, usize> = HashMap::new();
        for (i, e) in entries.iter().enumerate() {
            node_of.insert(id_of(e), i);
        }
        let mut roots = Vec::new();
        for entry in &entries {
            let parent = entry.get("parentId");
            let is_root = matches!(parent, Some(Value::Null)) || parent.and_then(Value::as_str) == Some(id_of(entry));
            if is_root {
                roots.push(node_of[id_of(entry)]);
                continue;
            }
            match parent.and_then(Value::as_str).and_then(|p| node_of.get(p)) {
                Some(p) => nodes[*p].children.push(node_of[id_of(entry)]),
                None => roots.push(node_of[id_of(entry)]),
            }
        }
        let stamp = |nodes: &[TreeNode], i: usize| super::time::date_time(nodes[i].entry.get("timestamp"));
        for n in 0..nodes.len() {
            let mut children = std::mem::take(&mut nodes[n].children);
            children.sort_by(|a, b| stamp(&nodes, *a).partial_cmp(&stamp(&nodes, *b)).unwrap_or(std::cmp::Ordering::Equal));
            nodes[n].children = children;
        }
        Tree { nodes, roots }
    }


    pub(super) fn append_entry(&mut self, entry: Value) -> io::Result<String> {
        let id = id_of(&entry).to_owned();
        let previous = self.leaf_id.take();
        let displaced = self.by_id.insert(id.clone(), self.file.entries().len());
        self.leaf_id = Some(id.clone());
        if let Err(e) = self.file.append(entry) {
            match displaced {
                Some(i) => self.by_id.insert(id, i),
                None => self.by_id.remove(&id),
            };
            self.leaf_id = previous;
            return Err(e);
        }
        Ok(id)
    }

    pub(super) fn new_id(&mut self) -> String {
        let by_id = &self.by_id;
        self.env.short_id(|id| by_id.contains_key(id))
    }

    pub(super) fn leaf_value(&self) -> Option<Value> {
        Some(self.leaf_id.clone().map_or(Value::Null, Value::String))
    }

    fn make_entry(&mut self, kind: &str, tail: Vec<(&str, Option<Value>)>) -> Value {
        let id = self.new_id();
        let timestamp = self.env.iso_now();
        let mut fields = vec![("type", Some(text(kind)))];
        fields.extend([("id", Some(Value::String(id))), ("parentId", self.leaf_value()), ("timestamp", Some(Value::String(timestamp)))]);
        fields.extend(tail);
        obj(fields)
    }

    pub fn append_message(&mut self, message: Value) -> io::Result<String> {
        let entry = self.make_entry("message", vec![("message", Some(message))]);
        self.append_entry(entry)
    }

    pub fn append_thinking_level_change(&mut self, level: &str) -> io::Result<String> {
        let entry = self.make_entry("thinking_level_change", vec![("thinkingLevel", Some(text(level)))]);
        self.append_entry(entry)
    }

    pub fn append_model_change(&mut self, provider: &str, model_id: &str) -> io::Result<String> {
        let entry = self.make_entry("model_change", vec![("provider", Some(text(provider))), ("modelId", Some(text(model_id)))]);
        self.append_entry(entry)
    }

    pub fn append_usage(&mut self, kind: &str, provider: &str, model: &str, usage: Value, note: Option<&str>) -> io::Result<String> {
        let entry = self.make_entry(
            "usage",
            vec![
                ("kind", Some(text(kind))),
                ("provider", Some(text(provider))),
                ("model", Some(text(model))),
                ("usage", Some(usage)),
                ("note", note.filter(|n| !n.is_empty()).map(text)),
            ],
        );
        self.append_entry(entry)
    }

    pub fn append_compaction(
        &mut self,
        summary: &str,
        first_kept_entry_id: Option<&str>,
        tokens_before: f64,
        details: Option<Value>,
        from_hook: Option<bool>,
        usage: Option<Value>,
    ) -> io::Result<String> {
        let timestamp = self.env.iso_now();
        let system = current_system_message(&self.session_projection().messages);
        let id = self.new_id();
        let system = system.map(|mut system| {
            system.set("timestamp", Value::Number(super::time::date_time(Some(&Value::String(timestamp.clone())))));
            system
        });
        let entry = obj(vec![
            ("type", Some(text("compaction"))),
            ("id", Some(Value::String(id.clone()))),
            ("parentId", self.leaf_value()),
            ("timestamp", Some(Value::String(timestamp))),
            ("summary", Some(text(summary))),
            ("firstKeptEntryId", Some(Value::String(first_kept_entry_id.unwrap_or(&id).to_owned()))),
            ("tokensBefore", Some(Value::Number(tokens_before))),
            ("details", details),
            ("usage", usage),
            ("fromHook", from_hook.map(Value::Bool)),
            ("systemMessage", system),
        ]);
        self.append_entry(entry)
    }

    pub fn append_custom_entry(&mut self, custom_type: &str, data: Option<Value>) -> io::Result<String> {
        let id = self.new_id();
        let timestamp = self.env.iso_now();
        let entry = obj(vec![
            ("type", Some(text("custom"))),
            ("customType", Some(text(custom_type))),
            ("data", data),
            ("id", Some(Value::String(id))),
            ("parentId", self.leaf_value()),
            ("timestamp", Some(Value::String(timestamp))),
        ]);
        self.append_entry(entry)
    }

    pub fn append_session_info(&mut self, name: &str) -> io::Result<String> {
        let mut flat = String::new();
        let mut in_break = false;
        for c in name.chars() {
            if c == '\r' || c == '\n' {
                if !in_break {
                    flat.push(' ');
                }
                in_break = true;
            } else {
                in_break = false;
                flat.push(c);
            }
        }
        let entry = self.make_entry("session_info", vec![("name", Some(text(crate::providers::js_trim(&flat))))]);
        self.append_entry(entry)
    }

    pub fn session_name(&self) -> Option<String> {
        let entry = self.file.entries().iter().rev().find(|e| type_of(e) == "session_info")?;
        Some(crate::providers::js_trim(entry.get("name").and_then(Value::as_str).unwrap_or("")).to_owned()).filter(|n| !n.is_empty())
    }

    pub fn append_custom_message_entry(&mut self, custom_type: &str, content: Value, display: Value, details: Option<Value>) -> io::Result<String> {
        let id = self.new_id();
        let timestamp = self.env.iso_now();
        let entry = obj(vec![
            ("type", Some(text("custom_message"))),
            ("customType", Some(text(custom_type))),
            ("content", Some(content)),
            ("display", Some(display)),
            ("details", details),
            ("id", Some(Value::String(id))),
            ("parentId", self.leaf_value()),
            ("timestamp", Some(Value::String(timestamp))),
        ]);
        self.append_entry(entry)
    }

    pub fn append_context_edit(&mut self, target_id: &str, replacement: Option<Value>) -> io::Result<String> {
        if let Some(r) = &replacement
            && !matches!(r.get("content"), Some(Value::String(_) | Value::Array(_))) {
                return Err(err("Context edit replacement must be null or contain string/array content"));
            }
        let target = self.entry(target_id).ok_or_else(|| not_found(target_id))?.clone();
        if !self.branch(None).iter().any(|e| id_of(e) == target_id) {
            return Err(err(format!("Entry {target_id} is not on the active branch")));
        }
        let role = if type_of(&target) == "message" { message_role(&target).to_owned() } else { "custom".to_owned() };
        let editable = type_of(&target) == "custom_message"
            || (type_of(&target) == "message" && matches!(role.as_str(), "user" | "assistant" | "toolResult"));
        if !editable {
            return Err(err(format!("Entry {target_id} does not contribute editable model content")));
        }
        let replacement = replacement.map(|r| match (r.get("content"), role.as_str()) {
            (Some(Value::String(s)), "assistant" | "toolResult") => obj(vec![(
                "content",
                Some(Value::Array(vec![obj(vec![("type", Some(text("text"))), ("text", Some(text(s)))])])),
            )]),
            _ => r,
        });
        let entry = self.make_entry(
            "context_edit",
            vec![("targetId", Some(text(target_id))), ("replacement", Some(replacement.unwrap_or(Value::Null)))],
        );
        self.append_entry(entry)
    }

    pub fn append_label_change(&mut self, target_id: &str, label: Option<&str>) -> io::Result<String> {
        if !self.by_id.contains_key(target_id) {
            return Err(not_found(target_id));
        }
        let entry = self.make_entry(
            "label",
            vec![("targetId", Some(text(target_id))), ("label", label.map(text))],
        );
        let timestamp = entry.get("timestamp").cloned().unwrap_or(Value::Null);
        let id = self.append_entry(entry)?;
        match label.filter(|l| !l.is_empty()) {
            Some(label) => set_label(&mut self.labels, target_id.to_owned(), label.to_owned(), timestamp),
            None => self.labels.retain(|l| l.target != target_id),
        }
        Ok(id)
    }


}

pub(super) fn set_label(labels: &mut Vec<Label>, target: String, label: String, timestamp: Value) {
    match labels.iter_mut().find(|l| l.target == target) {
        Some(slot) => {
            slot.label = label;
            slot.timestamp = timestamp;
        }
        None => labels.push(Label { target, label, timestamp }),
    }
}

pub(super) fn session_file_name(timestamp: &str, id: &str) -> String {
    format!("{}_{id}.jsonl", timestamp.replace([':', '.'], "-"))
}

pub(super) fn new_header(id: &str, timestamp: &str, cwd: &str, parent_session: Option<&str>) -> Value {
    obj(vec![
        ("type", Some(text("session"))),
        ("version", Some(Value::Number(f64::from(CURRENT_SESSION_VERSION)))),
        ("id", Some(text(id))),
        ("timestamp", Some(text(timestamp))),
        ("cwd", Some(text(cwd))),
        ("parentSession", parent_session.map(text)),
    ])
}

fn load_entries_peek(path: &Path) -> Option<Vec<Value>> {
    let text = std::fs::read_to_string(path).ok()?;
    let header = text.split('\n').filter(|l| !l.trim().is_empty()).find_map(|l| Value::parse(l).ok())?;
    (type_of(&header) == "session" && header.get("id").and_then(Value::as_str).is_some()).then(|| vec![header])
}