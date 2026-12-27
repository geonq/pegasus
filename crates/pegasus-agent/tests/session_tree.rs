
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};

use pegasus_agent::session::compact::{CompactionSettings, compute_file_lists, format_file_operations, prepare_compaction};
use pegasus_agent::session::{
    BranchSummary, Env, ForkPosition, Leaf, NavigateOptions, NewSessionOptions, SessionManager, Value, build_session_projection,
};

const BASE: u64 = 1_766_232_000_000;

#[derive(Default)]
struct Mock {
    tick: AtomicU64,
    uuid_calls: AtomicU64,
    uuid_next: AtomicU64,
    uuid_last: AtomicU64,
    byte_calls: AtomicU64,
}

fn mock_env(no_repeat: bool) -> (Env, Arc<Mock>) {
    let mock = Arc::new(Mock::default());
    mock.tick.store(BASE, SeqCst);
    let (m1, m2, m3) = (mock.clone(), mock.clone(), mock.clone());
    let env = Env::new(
        move || m1.tick.fetch_add(1, SeqCst) as f64,
        move || {
            let calls = m2.uuid_calls.fetch_add(1, SeqCst) + 1;
            let n = if !no_repeat && calls % 4 == 0 {
                m2.uuid_last.load(SeqCst)
            } else {
                let n = m2.uuid_next.fetch_add(1, SeqCst) + 1;
                m2.uuid_last.store(n, SeqCst);
                n
            };
            format!("{n:08x}-0000-4000-8000-000000000000")
        },
        move |bytes: &mut [u8]| {
            let calls = m3.byte_calls.fetch_add(1, SeqCst) + 1;
            for (i, b) in bytes.iter_mut().enumerate() {
                *b = ((calls * 31 + i as u64 * 7 + 3) & 255) as u8;
            }
        },
    );
    (env, mock)
}

fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or_else(|| panic!("op field {key} missing in {}", v.to_js_string()))
}

fn opt_s<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn opt_v(v: &Value, key: &str) -> Option<Value> {
    v.get(key).filter(|x| **x != Value::Null).cloned()
}

fn num(v: &Value, key: &str) -> f64 {
    v.get(key).and_then(Value::as_f64).unwrap()
}

fn resolve(v: &Value, results: &[Value]) -> Value {
    match v {
        Value::String(t) if t.len() > 1 && t.starts_with('@') && t[1..].bytes().all(|b| b.is_ascii_digit()) => {
            match results.get(t[1..].parse::<usize>().unwrap()) {
                Some(Value::String(id)) => Value::String(id.clone()),
                _ => Value::String("@missing".to_owned()),
            }
        }
        Value::Array(items) => Value::Array(items.iter().map(|i| resolve(i, results)).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(k, x)| (k.clone(), resolve(x, results))).collect()),
        other => other.clone(),
    }
}

fn norm(text: &str, dir: &Path) -> String {
    let dir = dir.display().to_string();
    let escaped = dir.replace('\\', "\\\\");
    text.replace(&escaped, "$DIR").replace(&dir, "$DIR").replace("$DIR\\\\", "$DIR/").replace("$DIR\\", "$DIR/")
}

fn obj(fields: Vec<(&str, Option<Value>)>) -> Value {
    Value::Object(fields.into_iter().filter_map(|(k, v)| v.map(|v| (k.to_owned(), v))).collect())
}

fn st(t: &str) -> Value {
    Value::String(t.to_owned())
}

fn strings(items: &[String]) -> Value {
    Value::Array(items.iter().map(|i| st(i)).collect())
}

fn id_or_null(id: Option<&str>) -> Value {
    id.map_or(Value::Null, st)
}

fn prepare_value(branch: &[Value]) -> Value {
    match prepare_compaction(branch, CompactionSettings::default()) {
        None => Value::Null,
        Some(p) => obj(vec![
            ("firstKeptEntryId", Some(st(&p.first_kept_entry_id))),
            ("messagesToSummarize", Some(Value::Array(p.messages_to_summarize.clone()))),
            ("turnPrefixMessages", Some(Value::Array(p.turn_prefix_messages.clone()))),
            ("isSplitTurn", Some(Value::Bool(p.is_split_turn))),
            ("tokensBefore", Some(Value::Number(p.tokens_before))),
            ("previousSummary", p.previous_summary.clone()),
            (
                "fileOps",
                Some(obj(vec![
                    ("read", Some(strings(&p.file_ops.read))),
                    ("written", Some(strings(&p.file_ops.written))),
                    ("edited", Some(strings(&p.file_ops.edited))),
                ])),
            ),
        ]),
    }
}

fn tree_value(sm: &SessionManager) -> Value {
    fn node(tree: &pegasus_agent::session::Tree, i: usize) -> Value {
        let n = &tree.nodes[i];
        obj(vec![
            ("id", n.entry.get("id").cloned()),
            ("label", n.label.as_deref().map(st)),
            ("labelTimestamp", n.label_timestamp.clone().filter(|t| *t != Value::Null)),
            ("children", Some(Value::Array(n.children.iter().map(|c| node(tree, *c)).collect()))),
        ])
    }
    let tree = sm.tree();
    Value::Array(tree.roots.iter().map(|r| node(&tree, *r)).collect())
}

fn snapshot(sm: &SessionManager) -> Value {
    let projection = sm.session_projection();
    let branch_entries: Vec<Value> = sm.branch(None).into_iter().cloned().collect();
    obj(vec![
        ("leafId", Some(id_or_null(sm.leaf_id()))),
        ("sessionId", Some(st(sm.session_id()))),
        ("entryCount", Some(Value::Number(sm.entry_count() as f64))),
        ("persisted", Some(Value::Bool(sm.is_persisted()))),
        ("branch", Some(Value::Array(branch_entries.iter().map(|e| e.get("id").cloned().unwrap()).collect()))),
        ("name", Some(sm.session_name().map_or(Value::Null, Value::String))),
        (
            "context",
            Some(obj(vec![
                ("messages", Some(Value::Array(projection.messages.clone()))),
                ("thinkingLevel", Some(projection.thinking_level.clone())),
                ("model", Some(projection.model.clone().unwrap_or(Value::Null))),
            ])),
        ),
        ("contextEntries", Some(Value::Array(sm.context_entries().iter().map(|e| e.get("id").cloned().unwrap()).collect()))),
        ("header", sm.header().cloned()),
        ("tree", Some(tree_value(sm))),
        ("prepare", Some(prepare_value(&branch_entries))),
    ])
}

struct Run {
    dir: PathBuf,
    cwd: String,
    other_cwd: String,
    env: Env,
    sm: Option<SessionManager>,
    checks: Vec<Value>,
}

impl Run {
    fn sm(&mut self) -> &mut SessionManager {
        self.sm.as_mut().expect("scenario created a session first")
    }

    fn op(&mut self, o: &Value) -> io::Result<Option<String>> {
        let id = |x: io::Result<String>| x.map(Some);
        let details = opt_v(o, "details");
        match s(o, "op") {
            "create" => {
                let options = NewSessionOptions { id: opt_s(o, "id").map(str::to_owned), parent_session: None };
                self.sm = Some(SessionManager::create(&self.cwd, &self.dir, options, self.env.clone())?);
                Ok(None)
            }
            "create_memory" => {
                self.sm = Some(SessionManager::in_memory(&self.cwd, NewSessionOptions::default(), Vec::new(), self.env.clone())?);
                Ok(None)
            }
            "message" => id(self.sm().append_message(o.get("message").unwrap().clone())),
            "thinking" => id(self.sm().append_thinking_level_change(s(o, "level"))),
            "model" => id(self.sm().append_model_change(s(o, "provider"), s(o, "modelId"))),
            "usage" => id(self.sm().append_usage(s(o, "kind"), s(o, "provider"), s(o, "model"), o.get("usage").unwrap().clone(), opt_s(o, "note"))),
            "compaction" => id(self.sm().append_compaction(
                s(o, "summary"),
                opt_s(o, "firstKept"),
                num(o, "tokensBefore"),
                details,
                o.get("fromHook").and_then(Value::as_bool),
                opt_v(o, "usage"),
            )),
            "compaction_auto" => {
                let settings = CompactionSettings { keep_recent_tokens: num(o, "keepRecentTokens"), ..CompactionSettings::default() };
                let branch: Vec<Value> = self.sm().branch(None).into_iter().cloned().collect();
                let Some(prep) = prepare_compaction(&branch, settings) else { return Ok(None) };
                let (read, modified) = compute_file_lists(&prep.file_ops);
                let summary = format!(
                    "auto summary of {}+{}{}",
                    prep.messages_to_summarize.len(),
                    prep.turn_prefix_messages.len(),
                    format_file_operations(&read, &modified)
                );
                let details = obj(vec![("readFiles", Some(strings(&read))), ("modifiedFiles", Some(strings(&modified)))]);
                id(self.sm().append_compaction(&summary, Some(&prep.first_kept_entry_id), prep.tokens_before, Some(details), None, None))
            }
            "custom" => id(self.sm().append_custom_entry(s(o, "customType"), opt_v(o, "data"))),
            "info" => id(self.sm().append_session_info(s(o, "name"))),
            "custom_message" => {
                id(self.sm().append_custom_message_entry(s(o, "customType"), o.get("content").unwrap().clone(), o.get("display").unwrap().clone(), details))
            }
            "context_edit" => id(self.sm().append_context_edit(s(o, "target"), opt_v(o, "replacement"))),
            "label" => id(self.sm().append_label_change(s(o, "target"), opt_s(o, "label"))),
            "branch" => self.sm().move_leaf(s(o, "to")).map(|()| None),
            "reset_leaf" => {
                self.sm().reset_leaf();
                Ok(None)
            }
            "branch_summary" => id(self.sm().branch_with_summary(
                opt_s(o, "to"),
                s(o, "summary"),
                details,
                o.get("fromHook").and_then(Value::as_bool),
                opt_v(o, "usage"),
            )),
            "entries_to_summarize" => {
                let (entries, common) = self.sm().entries_to_summarize(opt_s(o, "old"), opt_s(o, "new"));
                let ids = Value::Array(entries.iter().map(|e| e.get("id").cloned().unwrap()).collect());
                Ok(Some(obj(vec![("ids", Some(ids)), ("commonAncestorId", Some(id_or_null(common.as_deref())))]).to_js_string()))
            }
            "navigate" => {
                let summary = o.get("summary").map(|x| BranchSummary {
                    summary: s(x, "summary").to_owned(),
                    details: opt_v(x, "details"),
                    usage: opt_v(x, "usage"),
                    from_extension: x.get("fromExtension").and_then(Value::as_bool).unwrap_or(false),
                });
                let result = self.sm().navigate_tree(s(o, "target"), NavigateOptions { summary, label: opt_s(o, "label").map(str::to_owned) })?;
                Ok(Some(
                    obj(vec![("editorText", result.editor_text.as_deref().map(st)), ("summaryId", result.summary_entry_id.as_deref().map(st))]).to_js_string(),
                ))
            }
            "fork" => {
                let position = if s(o, "position") == "at" { ForkPosition::At } else { ForkPosition::Before };
                let text = self.sm().fork(s(o, "entry"), position)?;
                Ok(Some(obj(vec![("selectedText", text.as_deref().map(st))]).to_js_string()))
            }
            "reopen" => {
                let file = self.sm().session_file().unwrap().to_owned();
                self.sm = Some(SessionManager::open(&file, Some(&self.dir), None, self.env.clone())?);
                Ok(None)
            }
            "fork_from" => {
                let source = self.sm().session_file().unwrap().to_owned();
                let cwd = s(o, "cwd");
                assert_eq!(cwd, self.other_cwd);
                self.sm = Some(SessionManager::fork_from(&source, cwd, &self.dir, NewSessionOptions::default(), self.env.clone())?);
                Ok(None)
            }
            "write_raw" => {
                fs::create_dir_all(&self.dir)?;
                fs::write(self.dir.join(s(o, "name")), s(o, "text")).map(|()| None)
            }
            "open_file" => {
                self.sm = Some(SessionManager::open(&self.dir.join(s(o, "name")), Some(&self.dir), Some(&self.cwd), self.env.clone())?);
                Ok(None)
            }
            "check" => {
                let snap = snapshot(self.sm());
                self.checks.push(snap);
                Ok(None)
            }
            other => panic!("unknown op {other}"),
        }
    }
}

#[test]
fn scenarios_match_pi_session_manager() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/session-tree/scenarios.json");
    let doc = Value::parse(&fs::read_to_string(path).unwrap()).unwrap();
    let cwd = s(&doc, "cwd").to_owned();
    let other_cwd = s(&doc, "otherCwd").to_owned();
    let mut ops_total = 0;
    let mut checks_total = 0;
    let mut files_total = 0;
    for scenario in doc.get("scenarios").and_then(Value::as_array).unwrap() {
        let name = s(scenario, "name");
        let expected = scenario.get("expected").unwrap();
        let work = std::env::temp_dir().join(format!("pegasus-agent-tree-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&work);
        let dir = work.join("sessions");
        let (env, mock) = mock_env(scenario.get("noRepeat").and_then(Value::as_bool).unwrap_or(false));
        let mut run = Run { dir: dir.clone(), cwd: cwd.clone(), other_cwd: other_cwd.clone(), env, sm: None, checks: Vec::new() };

        let mut results: Vec<Value> = Vec::new();
        for (i, op) in scenario.get("ops").and_then(Value::as_array).unwrap().iter().enumerate() {
            let resolved = resolve(op, &results);
            let got = match run.op(&resolved) {
                Ok(Some(text)) => Value::String(norm(&text, &dir)),
                Ok(None) => Value::Null,
                Err(e) => obj(vec![("error", Some(Value::String(norm(&e.to_string(), &dir))))]),
            };
            let want = &expected.get("results").and_then(Value::as_array).unwrap()[i];
            assert_eq!(got.to_js_string(), want.to_js_string(), "{name}: op {i} {}", op.to_js_string());
            results.push(got);
            ops_total += 1;
        }

        let want_checks = expected.get("checks").and_then(Value::as_array).unwrap();
        assert_eq!(run.checks.len(), want_checks.len(), "{name}: check count");
        for (i, (got, want)) in run.checks.iter().zip(want_checks).enumerate() {
            assert_eq!(norm(&got.to_js_string(), &dir), want.to_js_string(), "{name}: check {i}");
            checks_total += 1;
        }

        let mut names: Vec<String> = match fs::read_dir(&dir) {
            Ok(read) => read.map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".jsonl")).collect(),
            Err(_) => Vec::new(),
        };
        names.sort();
        let Some(Value::Object(want_files)) = expected.get("files") else { panic!("files missing") };
        assert_eq!(names, want_files.iter().map(|(k, _)| k.clone()).collect::<Vec<_>>(), "{name}: session files");
        for (file, want) in want_files {
            let got = norm(&fs::read_to_string(dir.join(file)).unwrap(), &dir);
            assert_eq!(got, want.as_str().unwrap(), "{name}: bytes of {file}");
            files_total += 1;
        }

        assert_eq!(mock.tick.load(SeqCst) - BASE, num(expected, "ticks") as u64, "{name}: clock reads");
        assert_eq!(mock.uuid_calls.load(SeqCst), num(expected, "uuidCalls") as u64, "{name}: randomUUID calls");
        assert_eq!(mock.byte_calls.load(SeqCst), num(expected, "byteCalls") as u64, "{name}: getRandomValues calls");
        let _ = fs::remove_dir_all(&work);
    }
    eprintln!("session-tree parity: {ops_total} ops, {checks_total} snapshots, {files_total} session files byte-equal");
    assert!(ops_total >= 240 && checks_total >= 35 && files_total >= 22, "fixture too small");
}

fn fnv(text: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in text.bytes() {
        h = (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

#[test]
fn made_up_sessions_match_pi_context_tree_and_compaction() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let doc = Value::parse(&fs::read_to_string(root.join("session-tree/slices.json")).unwrap()).unwrap();
    let Value::Object(files) = &doc else { panic!("slices.json is an object") };
    let work = std::env::temp_dir().join(format!("pegasus-agent-slices-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).unwrap();
    let mut compactions = 0;
    for (file, want) in files {
        let copy = work.join(file);
        fs::copy(root.join("sessions").join(file), &copy).unwrap();
        let (env, _) = mock_env(false);
        let sm = SessionManager::open(&copy, Some(&work), None, env).unwrap();
        let entries: Vec<Value> = sm.entries().into_iter().cloned().collect();
        let leaf = sm.leaf_id().map_or(Leaf::Root, Leaf::Id);
        let projection = build_session_projection(&entries, leaf);
        let context = obj(vec![
            ("messages", Some(Value::Array(projection.messages.clone()))),
            ("thinkingLevel", Some(projection.thinking_level.clone())),
            ("model", Some(projection.model.clone().unwrap_or(Value::Null))),
        ]);
        let tree = sm.tree();
        fn node(tree: &pegasus_agent::session::Tree, i: usize) -> String {
            let n = &tree.nodes[i];
            let kids: Vec<String> = n.children.iter().map(|c| node(tree, *c)).collect();
            format!("{}({})[{}]", n.entry.get("id").and_then(Value::as_str).unwrap_or(""), n.label.as_deref().unwrap_or(""), kids.join(","))
        }
        let tree_text = tree.roots.iter().map(|r| node(&tree, *r)).collect::<Vec<_>>().join("|");
        let branch: Vec<Value> = sm.branch(None).into_iter().cloned().collect();

        let get = |k: &str| want.get(k).unwrap();
        assert_eq!(id_or_null(sm.leaf_id()).to_js_string(), get("leafId").to_js_string(), "{file}: leaf");
        assert_eq!(sm.entry_count() as f64, get("entries").as_f64().unwrap(), "{file}: entries");
        assert_eq!(branch.len() as f64, get("branch").as_f64().unwrap(), "{file}: branch");
        assert_eq!(projection.messages.len() as f64, get("messages").as_f64().unwrap(), "{file}: messages");
        assert_eq!(projection.thinking_level.to_js_string(), get("thinkingLevel").to_js_string(), "{file}: thinking level");
        assert_eq!(fnv(&context.to_js_string()), get("contextHash").as_str().unwrap(), "{file}: context bytes");
        assert_eq!(sm.context_entries().len() as f64, get("contextEntries").as_f64().unwrap(), "{file}: context entries");
        assert_eq!(fnv(&tree_text), get("treeHash").as_str().unwrap(), "{file}: tree");

        match (prepare_compaction(&branch, CompactionSettings::default()), get("prepare")) {
            (None, Value::Null) => {}
            (Some(p), w) if *w != Value::Null => {
                compactions += 1;
                assert_eq!(p.first_kept_entry_id, w.get("firstKeptEntryId").and_then(Value::as_str).unwrap(), "{file}: first kept");
                assert_eq!(p.tokens_before, w.get("tokensBefore").and_then(Value::as_f64).unwrap(), "{file}: tokens before");
                assert_eq!(p.is_split_turn, w.get("isSplitTurn").and_then(Value::as_bool).unwrap(), "{file}: split turn");
                assert_eq!(p.messages_to_summarize.len() as f64, w.get("toSummarize").and_then(Value::as_f64).unwrap(), "{file}: to summarize");
                assert_eq!(p.turn_prefix_messages.len() as f64, w.get("prefix").and_then(Value::as_f64).unwrap(), "{file}: prefix");
                let digest = Value::Array(vec![
                    Value::Array(p.messages_to_summarize.clone()),
                    Value::Array(p.turn_prefix_messages.clone()),
                    strings(&p.file_ops.read),
                    strings(&p.file_ops.written),
                    strings(&p.file_ops.edited),
                    p.previous_summary.clone().unwrap_or(Value::Null),
                ]);
                assert_eq!(fnv(&digest.to_js_string()), w.get("hash").and_then(Value::as_str).unwrap(), "{file}: compaction plan");
            }
            (got, want) => panic!("{file}: compaction plan presence differs: got {} want {}", got.is_some(), want.to_js_string()),
        }
    }
    let _ = fs::remove_dir_all(&work);
    eprintln!("slices: {} sessions, {compactions} with a compaction plan", files.len());
    assert!(files.len() >= 20 && compactions >= 2, "fixture too small");
}

#[test]
fn forking_an_old_session_keeps_its_history() {
    let work = std::env::temp_dir().join(format!("pegasus-agent-fork-old-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).unwrap();
    let v1 = r#"{"type":"session","id":"v1","timestamp":"2025-01-01T00:00:00.000Z","cwd":"C:\\w"}
{"type":"message","timestamp":"2025-01-01T00:00:01.000Z","message":{"role":"user","content":"a"}}
{"type":"message","timestamp":"2025-01-01T00:00:02.000Z","message":{"role":"hookMessage","content":"h"}}
{"type":"message","timestamp":"2025-01-01T00:00:03.000Z","message":{"role":"user","content":"b"}}
"#;
    let v2 = r#"{"type":"session","version":2,"id":"v2","timestamp":"2025-01-01T00:00:00.000Z","cwd":"C:\\w"}
{"type":"message","id":"m1","parentId":null,"timestamp":"2025-01-01T00:00:01.000Z","message":{"role":"user","content":"a"}}
{"type":"message","id":"m2","parentId":"m1","timestamp":"2025-01-01T00:00:02.000Z","message":{"role":"hookMessage","content":"h"}}
{"type":"message","id":"m3","parentId":"m2","timestamp":"2025-01-01T00:00:03.000Z","message":{"role":"user","content":"b"}}
"#;
    for (name, text) in [("v1", v1), ("v2", v2)] {
        let source = work.join(format!("{name}.jsonl"));
        fs::write(&source, text).unwrap();
        let fork = SessionManager::fork_from(&source, "C:\\other", &work.join(name), NewSessionOptions::default(), mock_env(false).0).unwrap();
        let roles: Vec<&str> = fork.branch(None).into_iter().map(|e| s(e.get("message").unwrap(), "role")).collect();
        assert_eq!(roles, ["user", "custom", "user"], "{name}");
        assert_eq!(fs::read_to_string(&source).unwrap(), text, "{name}: source untouched");
    }
    let _ = fs::remove_dir_all(&work);
}

#[test]
fn failed_append_keeps_the_leaf() {
    let work = std::env::temp_dir().join(format!("pegasus-agent-tree-rollback-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    let (env, _) = mock_env(false);
    let mut sm = SessionManager::create("C:\\w", &work, NewSessionOptions::default(), env).unwrap();
    let first = sm.append_thinking_level_change("high").unwrap();
    fs::write(sm.session_file().unwrap(), "taken").unwrap();
    let err = sm.append_message(Value::parse(r#"{"role":"user","content":"x"}"#).unwrap()).unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
    assert_eq!((sm.leaf_id(), sm.entry_count()), (Some(first.as_str()), 1));
    assert_eq!(fs::read_to_string(sm.session_file().unwrap()).unwrap(), "taken");
    let _ = fs::remove_dir_all(&work);
}
