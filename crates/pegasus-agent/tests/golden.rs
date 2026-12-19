//! Replays real pi session files through `SessionFile` and requires byte-identical output.
//! Committed slices live in tests/fixtures/sessions; set PEGASUS_SESSION_FIXTURE to a sessions
//! root (e.g. D:\pf\fixture) to also replay full files.

use std::fs;
use std::path::{Path, PathBuf};

use pegasus_agent::session::{SessionFile, Value};

fn jsonl_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            jsonl_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "jsonl") {
            out.push(path);
        }
    }
}

/// Returns (files, entries) after asserting every file replays byte-for-byte via append and rewrite.
fn replay_all(root: &Path, name: &str) -> (usize, usize) {
    let mut files = Vec::new();
    jsonl_files(root, &mut files);
    let work = std::env::temp_dir().join(format!("pegasus-agent-golden-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).unwrap();
    let mut entries = 0;
    let mut mismatched = Vec::new();
    for (i, source) in files.iter().enumerate() {
        let original = fs::read(source).unwrap();
        let text = std::str::from_utf8(&original).unwrap();
        let lines: Vec<Value> = text.lines().map(|l| Value::parse(l).unwrap()).collect();
        entries += lines.len();

        let appended = work.join(format!("{i}.jsonl"));
        let mut session = SessionFile::create(&appended, lines[0].clone());
        // Files without a user/assistant message come from pi opening an empty file, which writes
        // the header with _rewriteFile and appends from then on (session-manager.js:677-680).
        if !text.contains(r#""role":"user""#) && !text.contains(r#""role":"assistant""#) {
            session.rewrite().unwrap();
        }
        for entry in &lines[1..] {
            session.append(entry.clone()).unwrap();
        }
        if !appended.exists() || fs::read(&appended).unwrap() != original {
            mismatched.push(format!("append {}", source.display()));
        }

        let rewritten = work.join(format!("{i}.rewrite.jsonl"));
        fs::write(&rewritten, &original).unwrap();
        let mut session = SessionFile::open(&rewritten).unwrap();
        session.rewrite().unwrap();
        if fs::read(&rewritten).unwrap() != original {
            mismatched.push(format!("rewrite {}", source.display()));
        }
    }
    let leftovers = fs::read_dir(&work).unwrap().count();
    fs::remove_dir_all(&work).unwrap();
    assert!(mismatched.is_empty(), "not byte-identical:\n{}", mismatched.join("\n"));
    assert_eq!(leftovers, files.len() * 2, "rewrite left temp files behind");
    eprintln!("golden {}: {} files, {} entries, {} byte-equal", root.display(), files.len(), entries, files.len());
    (files.len(), entries)
}

#[test]
fn committed_slices_are_byte_identical() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sessions");
    let (files, entries) = replay_all(&root, "slices");
    assert!(files >= 20 && entries >= 1000, "fixture too small: {files} files, {entries} entries");
}

#[test]
fn full_fixture_is_byte_identical() {
    let Some(root) = std::env::var_os("PEGASUS_SESSION_FIXTURE") else {
        eprintln!("PEGASUS_SESSION_FIXTURE unset; skipped full fixture");
        return;
    };
    let (files, _) = replay_all(Path::new(&root), "full");
    assert!(files > 0);
}
