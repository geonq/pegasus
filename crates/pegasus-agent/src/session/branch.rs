use std::collections::{HashMap, HashSet};
use std::io;
use std::path::PathBuf;

use super::Value;
use super::context::{content_text, id_of, message_role, obj, parent_of, text, type_of};
use super::tree::{ForkPosition, NavigateOptions, NavigateResult, NewSessionOptions, SessionManager, new_header, not_found, err, session_file_name};
use super::writer::SessionFile;

impl SessionManager {
    pub fn move_leaf(&mut self, branch_from: &str) -> io::Result<()> {
        if !self.by_id.contains_key(branch_from) {
            return Err(not_found(branch_from));
        }
        self.leaf_id = Some(branch_from.to_owned());
        Ok(())
    }

    pub fn reset_leaf(&mut self) {
        self.leaf_id = None;
    }

    pub fn branch_with_summary(&mut self, branch_from: Option<&str>, summary: &str, details: Option<Value>, from_hook: Option<bool>, usage: Option<Value>) -> io::Result<String> {
        if let Some(id) = branch_from
            && !self.by_id.contains_key(id) {
                return Err(not_found(id));
            }
        let from_id = self.leaf_id.clone().unwrap_or_else(|| "root".to_owned());
        self.leaf_id = branch_from.map(str::to_owned);
        let id = self.new_id();
        let timestamp = self.env.iso_now();
        let entry = obj(vec![
            ("type", Some(text("branch_summary"))),
            ("id", Some(Value::String(id))),
            ("parentId", Some(branch_from.map_or(Value::Null, text))),
            ("timestamp", Some(Value::String(timestamp))),
            ("fromId", Some(Value::String(from_id))),
            ("summary", Some(text(summary))),
            ("details", details),
            ("usage", usage),
            ("fromHook", from_hook.map(Value::Bool)),
        ]);
        self.append_entry(entry)
    }

    pub fn entries_to_summarize(&self, old_leaf: Option<&str>, new_leaf: Option<&str>) -> (Vec<Value>, Option<String>) {
        let Some(old_leaf) = old_leaf else { return (Vec::new(), None) };
        let old_path: HashSet<&str> = self.branch(Some(old_leaf)).iter().map(|e| id_of(e)).collect();
        let new_path = match new_leaf {
            Some(id) => self.branch(Some(id)),
            None => Vec::new(),
        };
        let common = new_path.iter().rev().map(|e| id_of(e)).find(|id| old_path.contains(id)).map(str::to_owned);
        let mut entries = Vec::new();
        let mut current = Some(old_leaf.to_owned());
        while let Some(id) = current.filter(|id| Some(id) != common.as_ref()) {
            let Some(entry) = self.entry(&id) else { break };
            entries.push(entry.clone());
            current = parent_of(entry).map(str::to_owned);
        }
        entries.reverse();
        (entries, common)
    }

    pub fn navigate_tree(&mut self, target_id: &str, options: NavigateOptions) -> io::Result<NavigateResult> {
        let old_leaf = self.leaf_id.clone();
        if old_leaf.as_deref() == Some(target_id) {
            return Ok(NavigateResult::default());
        }
        let target = self.entry(target_id).ok_or_else(|| not_found(target_id))?.clone();
        let (new_leaf, editor_text) = if type_of(&target) == "message" && message_role(&target) == "user" {
            (parent_of(&target).map(str::to_owned), Some(content_text(target.get("message").and_then(|m| m.get("content")), "")))
        } else if type_of(&target) == "custom_message" {
            (parent_of(&target).map(str::to_owned), Some(content_text(target.get("content"), "")))
        } else {
            (Some(target_id.to_owned()), None)
        };
        let label = options.label.filter(|l| !l.is_empty());
        let mut summary_entry_id = None;
        match options.summary.filter(|s| !s.summary.is_empty()) {
            Some(s) => {
                let id = self.branch_with_summary(new_leaf.as_deref(), &s.summary, s.details, Some(s.from_extension), s.usage)?;
                if let Some(label) = &label {
                    self.append_label_change(&id, Some(label))?;
                }
                summary_entry_id = Some(id);
            }
            None => {
                match &new_leaf {
                    None => self.reset_leaf(),
                    Some(id) => self.move_leaf(id)?,
                }
                if let Some(label) = &label {
                    self.append_label_change(target_id, Some(label))?;
                }
            }
        }
        Ok(NavigateResult { editor_text, summary_entry_id })
    }

    pub fn fork_target(&self, entry_id: &str, position: ForkPosition) -> io::Result<(Option<String>, Option<String>)> {
        let invalid = || err("Invalid entry ID for forking");
        let selected = self.entry(entry_id).ok_or_else(invalid)?;
        match position {
            ForkPosition::At => Ok((Some(id_of(selected).to_owned()), None)),
            ForkPosition::Before => {
                if type_of(selected) != "message" || message_role(selected) != "user" {
                    return Err(invalid());
                }
                let content = selected.get("message").and_then(|m| m.get("content"));
                Ok((parent_of(selected).map(str::to_owned), Some(content_text(content, ""))))
            }
        }
    }

    pub fn fork(&mut self, entry_id: &str, position: ForkPosition) -> io::Result<Option<String>> {
        let (target_leaf, selected_text) = self.fork_target(entry_id, position)?;
        if !self.persist {
            match target_leaf {
                None => {
                    self.new_session(NewSessionOptions::default())?;
                }
                Some(leaf) => {
                    self.create_branched_session(&leaf)?;
                }
            }
            return Ok(selected_text);
        }
        let current = self.file.path().to_owned();
        let (dir, cwd, env) = (self.session_dir.clone(), self.cwd.clone(), self.env.clone());
        let next = match target_leaf {
            None => {
                let mut next = SessionManager::create(&cwd, &dir, NewSessionOptions::default(), env)?;
                next.new_session(NewSessionOptions { id: None, parent_session: Some(current.display().to_string()) })?;
                next
            }
            Some(leaf) => {
                if !current.exists() {
                    return Err(err("This session has not been saved yet. Send a message before cloning or forking it."));
                }
                let mut next = SessionManager::open(&current, Some(&dir), None, env)?;
                if next.create_branched_session(&leaf)?.is_none() {
                    return Err(err("Failed to create forked session"));
                }
                next
            }
        };
        *self = next;
        Ok(selected_text)
    }

    pub fn create_branched_session(&mut self, leaf_id: &str) -> io::Result<Option<PathBuf>> {
        let previous_file = self.persist.then(|| self.file.path().display().to_string());
        let path: Vec<Value> = self.branch(Some(leaf_id)).into_iter().cloned().collect();
        if path.is_empty() {
            return Err(not_found(leaf_id));
        }
        let mut kept: Vec<Value> = Vec::new();
        let mut replacement: HashMap<String, String> = HashMap::new();
        let mut pending: Vec<String> = Vec::new();
        let mut parent: Option<String> = None;
        for entry in &path {
            if type_of(entry) == "label" {
                pending.push(id_of(entry).to_owned());
                continue;
            }
            for label_id in pending.drain(..) {
                replacement.insert(label_id, id_of(entry).to_owned());
            }
            let mut copy = entry.clone();
            copy.set("parentId", parent.clone().map_or(Value::Null, Value::String));
            if let (true, Some(first)) = (type_of(entry) == "compaction", entry.get("firstKeptEntryId").and_then(Value::as_str))
                && first != id_of(entry)
                    && let Some(moved) = replacement.get(first) {
                        copy.set("firstKeptEntryId", text(moved));
                    }
            parent = Some(id_of(entry).to_owned());
            kept.push(copy);
        }
        let new_id = self.env.uuid_v7()?;
        let timestamp = self.env.iso_now();
        let new_file = self.session_dir.join(session_file_name(&timestamp, &new_id));
        let header = new_header(&new_id, &timestamp, &self.cwd, previous_file.as_deref().filter(|_| self.persist));
        let mut taken: HashSet<String> = kept.iter().map(|e| id_of(e).to_owned()).collect();
        let mut chain = kept.last().map(|e| id_of(e).to_owned());
        let mut label_entries = Vec::new();
        let to_write: Vec<(String, String, Value)> =
            self.labels.iter().filter(|l| kept.iter().any(|e| id_of(e) == l.target)).map(|l| (l.target.clone(), l.label.clone(), l.timestamp.clone())).collect();
        for (target, label, label_timestamp) in to_write {
            let id = {
                let taken = &taken;
                self.env.short_id(|id| taken.contains(id))
            };
            taken.insert(id.clone());
            label_entries.push(obj(vec![
                ("type", Some(text("label"))),
                ("id", Some(Value::String(id.clone()))),
                ("parentId", Some(chain.take().map_or(Value::Null, Value::String))),
                ("timestamp", Some(label_timestamp)),
                ("targetId", Some(Value::String(target))),
                ("label", Some(Value::String(label))),
            ]));
            chain = Some(id);
        }
        let mut entries = vec![header];
        entries.extend(kept);
        entries.extend(label_entries);
        self.session_id = new_id;
        if self.persist {
            self.file = SessionFile::restore(&new_file, entries, false, true);
            self.build_index();
            if self.file.has_conversation() {
                self.file.rewrite()?;
            }
            return Ok(Some(new_file));
        }
        self.file = SessionFile::restore(PathBuf::new(), entries, false, false);
        self.build_index();
        Ok(None)
    }
}